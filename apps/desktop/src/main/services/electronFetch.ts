import { net } from 'electron';
import type { Readable } from 'node:stream';
import { streamResponse } from './networkClient';

export async function electronFetch(url: string, init?: RequestInit): Promise<Response> {
  if (init?.redirect !== 'manual') return net.fetch(url, init);
  // Electron 34's net.fetch rejects manual redirects without exposing Location.
  const { signal } = init;
  signal?.throwIfAborted();
  const headers: Record<string, string> = Object.create(null);
  new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
  return new Promise((resolve, reject) => {
    const request = net.request({ url, headers, redirect: 'manual' });
    let body: Readable | undefined;
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => {
      const reason = signal?.reason;
      cleanup();
      reject(reason);
      body?.destroy(reason instanceof Error ? reason : new Error('Request aborted', { cause: reason }));
      request.abort();
    };
    signal?.addEventListener('abort', abort, { once: true });
    request.on('error', (error) => {
      cleanup();
      reject(error);
    });
    request.once('redirect', (status, _method, location) => {
      cleanup();
      request.abort();
      try {
        resolve(new Response(null, { status, headers: { Location: location } }));
      } catch (error) {
        reject(error);
      }
    });
    request.once('response', (message) => {
      const response = message as typeof message & Readable;
      body = response;
      response.on('error', reject);
      response.once('close', () => {
        cleanup();
        if (!response.readableEnded) request.abort();
      });
      try {
        resolve(streamResponse(response));
      } catch (error) {
        request.abort();
        reject(error);
      }
    });
    request.end();
  });
}
