import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesktopFetch } from '../main/services/networkClient';
import { listen } from './fixtures';

const target = 'http://example.com/subscription';
const useElectronNet = () => vi.fn(async (_url: string, _options?: RequestInit) => new Response('system'));

afterEach(() => vi.unstubAllGlobals());

describe('createDesktopFetch', () => {
  it('prioritizes the active local proxy and preserves headers, status and body', async () => {
    const proxy = vi.fn();
    let port: number | undefined = await listen(createServer((request, response) => {
      proxy(request.url, request.headers['user-agent']);
      response.writeHead(404, { 'subscription-userinfo': 'download=10' }).end('from proxy');
    }));
    const electronFetch = useElectronNet();
    const directFetch = vi.fn();
    vi.stubGlobal('fetch', directFetch);
    const fetch = createDesktopFetch({ getLocalProxyPort: () => port, useElectronNet: electronFetch });

    const response = await fetch(target, { headers: { 'User-Agent': 'Mock/1.0' } });
    expect(response.status).toBe(404);
    expect(response.headers.get('subscription-userinfo')).toBe('download=10');
    expect(await response.text()).toBe('from proxy');
    expect(proxy).toHaveBeenCalledWith(target, 'Mock/1.0');
    expect(electronFetch).not.toHaveBeenCalled();

    port = undefined;
    expect(await (await fetch(target)).text()).toBe('system');
    expect(electronFetch).toHaveBeenCalledOnce();
    expect(directFetch).not.toHaveBeenCalled();
  });

  it('falls back after a local proxy closes before sending headers', async () => {
    const port = await listen(createServer((request) => request.socket.destroy()));
    const electronFetch = useElectronNet();
    const fetch = createDesktopFetch({ getLocalProxyPort: () => port, useElectronNet: electronFetch });
    expect(await (await fetch(target)).text()).toBe('system');
    expect(electronFetch).toHaveBeenCalledWith(target, { headers: new Headers(), redirect: 'manual' });

    const directFetch = vi.fn().mockResolvedValue(new Response('direct'));
    vi.stubGlobal('fetch', directFetch);
    const fetchWithoutElectron = createDesktopFetch({ getLocalProxyPort: () => port });
    expect(await (await fetchWithoutElectron(target)).text()).toBe('direct');
    expect(directFetch).toHaveBeenCalledWith(target, {});
  });

  it('follows redirects and strips credentials on an origin change', async () => {
    const credentials = vi.fn();
    const port = await listen(createServer((request, response) => {
      const url = new URL(request.url!);
      credentials(request.headers.authorization, request.headers.cookie);
      if (url.pathname === '/subscription') response.writeHead(302, { Location: '/intermediate' }).end();
      else if (url.pathname === '/intermediate') response.writeHead(307, { Location: 'http://cdn.example.com/asset' }).end();
      else response.end('asset');
    }));
    const fetch = createDesktopFetch({ getLocalProxyPort: () => port });
    const response = await fetch(target, { headers: { Authorization: 'Bearer fixture', Cookie: 'test=fixture' } });
    expect(await response.text()).toBe('asset');
    expect(credentials.mock.calls).toEqual([['Bearer fixture', 'test=fixture'], ['Bearer fixture', 'test=fixture'], [undefined, undefined]]);
  });

  it('enforces redirect mode and a redirect limit without retrying on Electron', async () => {
    const requests = vi.fn();
    const port = await listen(createServer((request, response) => {
      requests(request.url);
      response.writeHead(302, { Location: '/subscription' }).end();
    }));
    const electronFetch = useElectronNet();
    const fetch = createDesktopFetch({ getLocalProxyPort: () => port, useElectronNet: electronFetch });
    await expect(fetch(target, { redirect: 'error' })).rejects.toThrow('Unexpected HTTP redirect');
    expect(requests).toHaveBeenCalledOnce();
    const response = await fetch(target, { redirect: 'manual' });
    expect(response.status).toBe(302);
    await response.body?.cancel();
    expect(requests).toHaveBeenCalledTimes(2);
    await expect(fetch(target)).rejects.toThrow('Too many HTTP redirects');
    expect(requests).toHaveBeenCalledTimes(8);
    expect(electronFetch).not.toHaveBeenCalled();
  });

  it('follows HTTPS asset redirects on Electron and rejects downgraded destinations', async () => {
    const release = 'https://github.com/example/core/releases/download/v1.0.0/core.zip';
    const asset = 'https://assets.example.com/core.zip';
    const electronFetch = vi.fn()
      .mockResolvedValueOnce(Response.redirect(asset, 302))
      .mockResolvedValueOnce(new Response('archive'))
      .mockResolvedValueOnce(Response.redirect('http://assets.example.com/core.zip', 302));
    const fetch = createDesktopFetch({ useElectronNet: electronFetch });
    expect(await (await fetch(release, { httpsOnly: true })).text()).toBe('archive');
    await expect(fetch(release, { httpsOnly: true })).rejects.toThrow('Expected an HTTPS URL');
    expect(electronFetch.mock.calls.map(([url, init]) => [url, init.redirect])).toEqual([
      [release, 'manual'], [asset, 'manual'], [release, 'manual'],
    ]);
  });

  it('streams a response before the download completes', async () => {
    const chunk = Buffer.alloc(256 * 1024, 1);
    let release!: () => void;
    const downloadCanFinish = new Promise<void>((resolve) => { release = resolve; });
    const port = await listen(createServer(async (_request, response) => {
      response.writeHead(200, { 'Content-Length': chunk.length * 2 });
      response.write(chunk);
      await downloadCanFinish;
      response.end(chunk);
    }));
    const fetch = createDesktopFetch({ getLocalProxyPort: () => port });
    try {
      const response = await fetch(target, { signal: AbortSignal.timeout(1000) });
      expect(response.headers.get('content-length')).toBe(String(chunk.length * 2));
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(first.value?.length).toBeGreaterThan(0);
      release();
      let bytes = first.value?.length ?? 0;
      for (let read = await reader.read(); !read.done; read = await reader.read()) bytes += read.value.length;
      expect(bytes).toBe(chunk.length * 2);
    } finally {
      release();
    }
  });

  it('does not retry after an abort, timeout, or body error', async () => {
    const port = await listen(createServer((request, response) => {
      if (request.url === target) return;
      response.writeHead(200, { 'Content-Length': 100 });
      response.write('partial', () => request.socket.end());
    }));
    const electronFetch = useElectronNet();
    const fetch = createDesktopFetch({ getLocalProxyPort: () => port, useElectronNet: electronFetch });
    const aborted = AbortSignal.abort(new Error('Cancelled'));
    await expect(fetch(target, { signal: aborted })).rejects.toThrow('Cancelled');
    await expect(fetch(target, { signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ name: 'TimeoutError' });
    const response = await fetch('http://example.com/broken');
    await expect(response.text()).rejects.toThrow();
    expect(electronFetch).not.toHaveBeenCalled();
  });
});
