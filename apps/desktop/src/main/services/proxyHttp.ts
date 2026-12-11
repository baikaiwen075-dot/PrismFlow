import { Agent as HttpAgent, request, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

type Reply = { response: IncomingMessage; close(): void };
export const proxyBufferSize = 256 * 1024;

export function isRedirectStatus(status: number): boolean {
  return [301, 302, 303, 307, 308].includes(status);
}

function openTunnel(target: URL, port: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const authority = `${target.hostname}:${target.port || 443}`;
    const options = { highWaterMark: proxyBufferSize };
    const connect = request({
      ...options,
      hostname: '127.0.0.1', port, path: authority, method: 'CONNECT',
      headers: { Host: authority }, agent: false, signal,
    });
    connect.on('socket', (socket) => socket.setNoDelay(true));
    connect.once('error', reject);
    connect.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || signal.aborted) {
        socket.destroy();
        reject(signal.aborted ? signal.reason : new Error(`Proxy CONNECT returned HTTP ${response.statusCode}`));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    connect.end();
  });
}

export function createProxyClient(port: number) {
  const socketOptions = { highWaterMark: proxyBufferSize };
  const http = new HttpAgent({ ...socketOptions, keepAlive: true });
  const https = new HttpsAgent({ ...socketOptions, keepAlive: true });
  https.createConnection = (options, callback) => {
    const { tunnelTarget, tunnelSignal } = options as typeof options & {
      tunnelTarget: URL; tunnelSignal: AbortSignal;
    };
    const host = tunnelTarget.hostname.replace(/^\[|\]$/g, '');
    void openTunnel(tunnelTarget, port, tunnelSignal).then((socket) => {
      callback?.(null, tlsConnect({ ...socketOptions, socket, host, servername: isIP(host) ? undefined : host }));
    }, (error: Error) => {
      // Node's Agent callback only receives a socket on success.
      if (callback) (callback as (error: Error) => void)(error);
    });
    return undefined;
  };

  async function get(url: string, signal: AbortSignal): Promise<Reply> {
    let target = new URL(url);
    for (let redirects = 0; redirects <= 5; redirects++) {
      signal.throwIfAborted();
      if (target.username || target.password) throw new Error('Probe URL must not contain credentials');
      if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('Expected an HTTP probe URL');
      target.hash = '';
      const reply = await requestThroughProxy(target, signal);
      const { statusCode = 0, headers } = reply.response;
      if (isRedirectStatus(statusCode) && headers.location) {
        reply.close();
        target = new URL(headers.location, target);
        continue;
      }
      if (statusCode < 200 || statusCode >= 300) {
        reply.close();
        throw new Error(`Probe returned HTTP ${statusCode}`);
      }
      return reply;
    }
    throw new Error('Too many redirects during probe');
  }

  function requestThroughProxy(target: URL, signal: AbortSignal, headers?: Headers): Promise<Reply> {
    const secure = target.protocol === 'https:';
    const requestHeaders: Record<string, string> = Object.create(null);
    headers?.forEach((value, name) => { requestHeaders[name] = value; });
    requestHeaders.host = target.host;
    requestHeaders['accept-encoding'] = 'identity';

    return new Promise((resolve, reject) => {
      const options = { ...socketOptions, signal, headers: requestHeaders, tunnelTarget: target, tunnelSignal: signal };
      const req = secure
        ? httpsRequest(target, { ...options, agent: https })
        : request({ ...options, hostname: '127.0.0.1', port, path: target.href, agent: http });
      req.on('socket', (socket) => socket.setNoDelay(true));
      req.once('error', reject);
      req.once('response', (response: IncomingMessage) => {
        response.on('error', () => {});
        resolve({ response, close: () => { if (!response.readableEnded) response.destroy(); } });
      });
      req.end();
    });
  }

  return { get, request: requestThroughProxy, close() { http.destroy(); https.destroy(); } };
}
