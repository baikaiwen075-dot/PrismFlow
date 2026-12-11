import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { downloadWebDav, testWebDav, uploadWebDav } from '../main/services/webdavSync';
import { listen } from './fixtures';

const credentials = { username: 'mock-user', password: 'mock-password' };
const authHeader = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
const config = (port: number) => ({
  enabled: true, endpoint: `http://127.0.0.1:${port}/dav`, remotePath: '/mock.json', ...credentials,
});

it('tests the endpoint collection with authenticated Depth: 0 PROPFIND', async () => {
  const calls: Array<[string | undefined, string | undefined, string | undefined, string | undefined]> = [];
  const port = await listen(createServer((request, response) => {
    calls.push([request.method, request.url, request.headers.depth as string, request.headers.authorization]);
    response.writeHead(207).end();
  }));
  const settings = { ...config(port), endpoint: `http://localhost:${port}/dav` };
  expect(await testWebDav(settings)).toMatchObject({ ok: true, status: 207 });
  expect(calls).toEqual([['PROPFIND', '/dav', '0', authHeader]]);
});

it('tries OPTIONS when PROPFIND is unsupported', async () => {
  const methods: Array<string | undefined> = [];
  const port = await listen(createServer((request, response) => {
    methods.push(request.method);
    const status = request.headers.authorization !== authHeader ? 401 : request.method === 'OPTIONS' ? 204 : 405;
    response.writeHead(status).end();
  }));
  expect(await testWebDav(config(port))).toMatchObject({ ok: true, status: 204 });
  expect(methods).toEqual(['PROPFIND', 'OPTIONS']);
});

it('creates parent collections and transfers authenticated UTF-8 JSON at the normalized path', async () => {
  const calls: Array<[string | undefined, string | undefined, string | undefined]> = [];
  let uploaded = '';
  let contentType: string | undefined;
  const port = await listen(createServer((request, response) => {
    calls.push([request.method, request.url, request.headers.authorization]);
    if (request.method === 'MKCOL') {
      if (request.url === '/dav/backups') response.writeHead(405).end();
      else if (request.url === '/dav/backups/2026%20mock') response.writeHead(301).end();
      else request.destroy();
    } else if (request.method === 'PUT') {
      contentType = request.headers['content-type'];
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { uploaded += chunk; });
      request.on('end', () => response.writeHead(201).end());
    } else {
      response.end(uploaded);
    }
  }));
  const settings = { ...config(port), remotePath: '//backups//2026%20mock\\./weekly/一号.json' };
  const payload = JSON.stringify({ name: '一号' });
  const started = Date.now();
  const result = await uploadWebDav(settings, payload);
  expect(result.ok).toBe(true);
  expect(result.syncedAt).toBeGreaterThanOrEqual(started);
  expect(uploaded).toBe(payload);
  expect(contentType).toBe('application/json; charset=utf-8');
  await expect(downloadWebDav(settings)).resolves.toEqual({ payload });
  expect(calls).toEqual([
    ['MKCOL', '/dav/backups', authHeader],
    ['MKCOL', '/dav/backups/2026%20mock', authHeader],
    ['MKCOL', '/dav/backups/2026%20mock/weekly', authHeader],
    ['PUT', '/dav/backups/2026%20mock/weekly/%E4%B8%80%E5%8F%B7.json', authHeader],
    ['GET', '/dav/backups/2026%20mock/weekly/%E4%B8%80%E5%8F%B7.json', authHeader],
  ]);
});

it.each([true, false])('rejects oversized downloads (advertised size: %s)', async (advertisedSize) => {
  const length = 16 * 1024 * 1024 + 1;
  const port = await listen(createServer((_request, response) => {
    if (advertisedSize) {
      response.setHeader('Content-Length', length).end(' ');
    } else {
      response.setHeader('Transfer-Encoding', 'chunked').end(Buffer.alloc(length, 0x20));
    }
  }));
  await expect(downloadWebDav(config(port))).rejects.toThrow('WebDAV download exceeds 16 MB');
});

it('applies the 20-second timeout to the response body', async () => {
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  const port = await listen(createServer((_request, response) => {
    response.write('{');
    setImmediate(() => controller.abort());
  }));
  try {
    await expect(downloadWebDav(config(port))).rejects.toThrow('WebDAV request timed out');
    expect(timeout).toHaveBeenCalledWith(20_000);
  } finally {
    timeout.mockRestore();
  }
});

it('reports numeric HTTP status without echoing the response or retrying failed authentication', async () => {
  const methods: Array<string | undefined> = [];
  const port = await listen(createServer((request, response) => {
    methods.push(request.method);
    request.resume();
    response.writeHead(401, credentials.password).end(authHeader);
  }));
  const settings = config(port);
  await expect(testWebDav(settings)).resolves.toEqual({ ok: false, status: 401, message: 'WebDAV server returned HTTP 401' });
  await expect(uploadWebDav(settings, '{}')).rejects.toThrow(/^WebDAV server returned HTTP 401$/);
  await expect(downloadWebDav(settings)).rejects.toThrow(/^WebDAV server returned HTTP 401$/);
  expect(methods).toEqual(['PROPFIND', 'PUT', 'GET']);
});

it('rejects credential-bearing and public plaintext URLs without exposing credentials', async () => {
  const settings = config(1);
  await expect(testWebDav({ ...settings, endpoint: `https://mock-user:${credentials.password}@example.com/dav` }))
    .resolves.toEqual({ ok: false, message: 'Enter WebDAV credentials separately from the endpoint URL' });
  await expect(downloadWebDav({ ...settings, endpoint: 'http://192.0.2.1/dav' }))
    .rejects.toThrow('Plain HTTP WebDAV requires a loopback or private LAN address');
  await expect(uploadWebDav({ ...settings, remotePath: '/%2e%2e/mock.json' }, '{}'))
    .rejects.toThrow('Invalid WebDAV remote path');
});

it('keeps credentials on the configured endpoint by leaving redirects unfollowed', async () => {
  const redirected = vi.fn();
  const otherPort = await listen(createServer((_request, response) => { redirected(); response.end('{}'); }));
  const port = await listen(createServer((_request, response) => {
    response.writeHead(302, { Location: `http://127.0.0.1:${otherPort}/mock.json` }).end();
  }));
  await expect(downloadWebDav(config(port))).rejects.toThrow('WebDAV server returned HTTP 302');
  expect(redirected).not.toHaveBeenCalled();
});

it('rejects oversized uploads before issuing any WebDAV network request', async () => {
  const touched = vi.fn();
  const port = await listen(createServer((_request, response) => { touched(); response.end(); }));
  const huge = `{"data":"${'a'.repeat(16 * 1024 * 1024)}"}`;
  await expect(uploadWebDav(config(port), huge)).rejects.toThrow('WebDAV upload exceeds 16 MB');
  expect(touched).not.toHaveBeenCalled();
});
