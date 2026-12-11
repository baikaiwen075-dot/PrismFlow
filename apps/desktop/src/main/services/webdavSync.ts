import { lookup } from 'node:dns';
import { request as requestHttp, type IncomingMessage } from 'node:http';
import { request as requestHttps } from 'node:https';
import { isIP, isIPv4, type LookupFunction } from 'node:net';
import type { WebDavSyncConfig } from '@prismflow/core';

const TIMEOUT_MS = 20_000;
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const LAN_ONLY = 'Plain HTTP WebDAV requires a loopback or private LAN address';
const DOWNLOAD_TOO_LARGE = 'WebDAV download exceeds 16 MB';

function isLocalAddress(address: string): boolean {
  if (address === '::1') return true;
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168);
}

// Filter the addresses used by the socket itself so it cannot resolve the name again after validation.
const lookupLocal: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '');
    const localAddresses = addresses.filter(({ address }) => isLocalAddress(address));
    const first = localAddresses[0];
    if (!first) return callback(new Error(LAN_ONLY), '');
    callback(null, options.all ? localAddresses : first.address, first.family);
  });
};

function connection(config: WebDavSyncConfig): { endpoint: URL; headers: Record<string, string> } {
  if (typeof config?.endpoint !== 'string') throw new Error('Invalid WebDAV endpoint');
  const input = config.endpoint.trim();
  const authority = /^https?:\/\/([^/?#\\]*)/i.exec(input)?.[1];
  if (!authority) throw new Error('Expected an HTTP or HTTPS WebDAV endpoint');
  let endpoint: URL;
  try { endpoint = new URL(input); } catch { throw new Error('Invalid WebDAV endpoint'); }
  if (authority.includes('@') || endpoint.username || endpoint.password) {
    throw new Error('Enter WebDAV credentials separately from the endpoint URL');
  }
  endpoint.hash = '';
  const hostname = endpoint.hostname.replace(/^\[|\]$/g, '');
  if (endpoint.protocol === 'http:' && isIP(hostname) && !isLocalAddress(hostname)) throw new Error(LAN_ONLY);

  const { username, password = '' } = config;
  if (typeof username !== 'string' || username.includes(':') || typeof password !== 'string') {
    throw new Error('Invalid WebDAV credentials');
  }
  const headers: Record<string, string> = {};
  if (username || password) headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
  return { endpoint, headers };
}

function remoteSegments(remotePath: string): string[] {
  if (typeof remotePath !== 'string') throw new Error('Invalid WebDAV remote path');
  try {
    const segments = remotePath.trim().split(/[\/\\]+/).filter(Boolean).map((part) => {
      const segment = decodeURIComponent(part);
      if (segment === '..' || /[\/\\\u0000-\u001f\u007f]/.test(segment)) throw new Error();
      return encodeURIComponent(segment);
    }).filter((segment) => segment !== '.');
    if (segments.length) return segments;
  } catch {
    throw new Error('Invalid WebDAV remote path');
  }
  throw new Error('Invalid WebDAV remote path');
}

function remoteUrl(endpoint: URL, segments: string[]): URL {
  const target = new URL(endpoint);
  target.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/${segments.join('/')}`;
  return target;
}

function connectionError(signal: AbortSignal): Error {
  return new Error(signal.aborted ? 'WebDAV request timed out' : 'WebDAV connection failed');
}

async function request(
  target: URL, method: string, headers: Record<string, string>, signal: AbortSignal, payload?: string,
): Promise<IncomingMessage> {
  const isHttps = target.protocol === 'https:';
  const send = isHttps ? requestHttps : requestHttp;
  try {
    return await new Promise<IncomingMessage>((resolve, reject) => {
      const request = send(target, { method, headers, signal, agent: false, lookup: isHttps ? undefined : lookupLocal }, resolve);
      request.once('error', reject);
      request.end(payload);
    });
  } catch (error) {
    if (error instanceof Error && error.message === LAN_ONLY) throw new Error(LAN_ONLY);
    throw connectionError(signal);
  }
}

async function requestStatus(
  target: URL, method: string, headers: Record<string, string>, signal: AbortSignal, payload?: string,
): Promise<number> {
  const response = await request(target, method, headers, signal, payload);
  response.destroy();
  return response.statusCode ?? 0;
}

function successful(status: number): boolean {
  return status >= 200 && status < 300;
}

function requireJson(payload: string): void {
  try {
    if (typeof payload !== 'string') throw new Error();
    JSON.parse(payload);
  } catch {
    throw new Error('Invalid WebDAV JSON payload');
  }
}

export async function testWebDav(config: WebDavSyncConfig): Promise<{ ok: boolean; status?: number; message?: string }> {
  try {
    const { endpoint, headers } = connection(config);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let status = await requestStatus(endpoint, 'PROPFIND', { ...headers, Depth: '0' }, signal);
    if (status === 405 || status === 501) status = await requestStatus(endpoint, 'OPTIONS', headers, signal);
    const ok = successful(status);
    return { ok, status, message: ok ? 'WebDAV connection succeeded' : `WebDAV server returned HTTP ${status}` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'WebDAV connection failed' };
  }
}

export async function uploadWebDav(config: WebDavSyncConfig, payload: string): Promise<{ ok: true; syncedAt: number }> {
  const { endpoint, headers } = connection(config);
  const segments = remoteSegments(config.remotePath);
  requireJson(payload);
  const payloadBytes = Buffer.byteLength(payload, 'utf8');
  if (payloadBytes > MAX_DOWNLOAD_BYTES) throw new Error('WebDAV upload exceeds 16 MB');
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let depth = 1; depth < segments.length; depth++) {
    try {
      await requestStatus(remoteUrl(endpoint, segments.slice(0, depth)), 'MKCOL', headers, signal);
    } catch (error) {
      if (signal.aborted) throw error;
    }
  }
  const status = await requestStatus(remoteUrl(endpoint, segments), 'PUT', {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payloadBytes),
  }, signal, payload);
  if (!successful(status)) throw new Error(`WebDAV server returned HTTP ${status}`);
  return { ok: true, syncedAt: Date.now() };
}

export async function downloadWebDav(config: WebDavSyncConfig): Promise<{ payload: string }> {
  const { endpoint, headers } = connection(config);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const response = await request(remoteUrl(endpoint, remoteSegments(config.remotePath)), 'GET', headers, signal);
  const status = response.statusCode ?? 0;
  if (!successful(status)) {
    response.destroy();
    throw new Error(`WebDAV server returned HTTP ${status}`);
  }
  if (Number(response.headers['content-length']) > MAX_DOWNLOAD_BYTES) {
    response.destroy();
    throw new Error(DOWNLOAD_TOO_LARGE);
  }
  let bytes = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > MAX_DOWNLOAD_BYTES) break;
      chunks.push(chunk);
    }
  } catch {
    throw connectionError(signal);
  }
  if (bytes > MAX_DOWNLOAD_BYTES) throw new Error(DOWNLOAD_TOO_LARGE);
  const payload = Buffer.concat(chunks, bytes).toString('utf8');
  requireJson(payload);
  return { payload };
}
