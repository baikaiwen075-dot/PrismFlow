import { Readable } from 'node:stream';
import { createProxyClient, isRedirectStatus, proxyBufferSize } from './proxyHttp';

type FetchOptions = Pick<RequestInit, 'headers' | 'redirect' | 'signal'> & { httpsOnly?: boolean };
export type DesktopFetch = (input: string | URL, options?: FetchOptions) => Promise<Response>;

interface DesktopFetchOptions {
  getLocalProxyPort?: () => number | undefined;
  useElectronNet?: (input: string, options?: RequestInit) => Promise<Response>;
}

function validateTarget(target: URL, httpsOnly?: boolean): void {
  if (target.username || target.password) throw new TypeError('Request URL must not contain credentials');
  if (target.protocol !== 'https:' && (httpsOnly || target.protocol !== 'http:')) {
    throw new TypeError(httpsOnly ? 'Expected an HTTPS URL' : 'Expected an HTTP or HTTPS URL');
  }
  target.hash = '';
}

async function followRedirects(
  target: URL, headers: Headers, options: FetchOptions, request: (target: URL, headers: Headers) => Promise<Response>,
): Promise<Response> {
  for (let redirects = 0; ; redirects++) {
    options.signal?.throwIfAborted();
    const response = await request(target, headers);
    if (!isRedirectStatus(response.status) || options.redirect === 'manual') return response;
    if (options.redirect === 'error') {
      await response.body?.cancel();
      throw new TypeError('Unexpected HTTP redirect');
    }
    const location = response.headers.get('location');
    if (!location) return response;
    await response.body?.cancel();
    if (redirects === 5) throw new TypeError('Too many HTTP redirects');
    const next = new URL(location, target);
    validateTarget(next, options.httpsOnly);
    if (next.origin !== target.origin) {
      for (const name of ['authorization', 'proxy-authorization', 'cookie', 'cookie2']) headers.delete(name);
    }
    target = next;
  }
}

export function streamResponse(response: Readable & {
  statusCode?: number; statusMessage?: string; rawHeaders: string[];
}): Response {
  const { statusCode = 0, statusMessage, rawHeaders } = response;
  const headers = new Headers();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    headers.append(rawHeaders[index], rawHeaders[index + 1]);
  }
  const empty = statusCode === 204 || statusCode === 205 || statusCode === 304;
  if (empty) response.resume();
  const body = empty ? null : Readable.toWeb(response, {
    strategy: { highWaterMark: proxyBufferSize, size: (chunk: Uint8Array) => chunk.byteLength },
  }) as ReadableStream<Uint8Array>;
  return new Response(body, { status: statusCode, statusText: statusMessage, headers });
}

async function fetchViaProxy(port: number, target: URL, headers: Headers, signal: AbortSignal, onHeaders: () => void) {
  const proxy = createProxyClient(port);
  try {
    const { response, close } = await proxy.request(target, signal, headers);
    onHeaders();
    response.once('close', proxy.close);
    try {
      signal.throwIfAborted();
      return streamResponse(response);
    } catch (error) {
      close();
      throw error;
    }
  } catch (error) {
    proxy.close();
    throw error;
  }
}

export function createDesktopFetch({ getLocalProxyPort, useElectronNet }: DesktopFetchOptions = {}): DesktopFetch {
  const systemFetch = (input: string | URL, options: RequestInit) => useElectronNet
    ? useElectronNet(input.toString(), options)
    : globalThis.fetch(input, options);

  return async (input, options = {}) => {
    const { httpsOnly, ...requestInit } = options;
    const target = new URL(input);
    validateTarget(target, httpsOnly);
    requestInit.signal?.throwIfAborted();
    const port = getLocalProxyPort?.();
    if (port !== undefined) {
      const headers = new Headers(requestInit.headers);
      const signal = requestInit.signal ?? new AbortController().signal;
      let receivedHeaders = false;
      try {
        return await followRedirects(target, headers, options, (url, requestHeaders) =>
          fetchViaProxy(port, url, requestHeaders, signal, () => { receivedHeaders = true; }));
      } catch (error) {
        signal.throwIfAborted();
        if (receivedHeaders) throw error;
      }
    }
    if ((httpsOnly || useElectronNet) && (!requestInit.redirect || requestInit.redirect === 'follow')) {
      return followRedirects(target, new Headers(requestInit.headers), options, (url, headers) =>
        systemFetch(url, { ...requestInit, headers, redirect: 'manual' }));
    }
    return systemFetch(input, requestInit);
  };
}

export const desktopFetch = createDesktopFetch();
