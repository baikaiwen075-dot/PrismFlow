import { request, type IncomingMessage } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import { isIP, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

type Reply = { response: IncomingMessage; close(): void };

function openTunnel(target: URL, port: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const authority = `${target.hostname}:${target.port || 443}`;
    const connect = request({
      hostname: '127.0.0.1', port, path: authority, method: 'CONNECT',
      headers: { Host: authority }, agent: false, signal,
    });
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

export async function proxyGet(url: string, port: number, signal: AbortSignal): Promise<Reply> {
  let target = new URL(url);
  for (let redirects = 0; redirects <= 5; redirects++) {
    signal.throwIfAborted();
    if (target.username || target.password) throw new Error('Probe URL must not contain credentials');
    if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('Expected an HTTP probe URL');
    target.hash = '';
    const reply = await requestThroughProxy(target, port, signal);
    const { statusCode = 0, headers } = reply.response;
    if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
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

async function requestThroughProxy(target: URL, port: number, signal: AbortSignal): Promise<Reply> {
  const secure = target.protocol === 'https:';
  const tunnel = secure ? await openTunnel(target, port, signal) : undefined;
  const agent = tunnel ? new Agent({ keepAlive: false }) : undefined;
  if (agent && tunnel) {
    const host = target.hostname.replace(/^\[|\]$/g, '');
    agent.createConnection = () => tlsConnect({
      socket: tunnel, host, servername: isIP(host) ? undefined : host,
    });
  }
  const dispose = () => {
    agent?.destroy();
    tunnel?.destroy();
  };
  try {
    return await new Promise<Reply>((resolve, reject) => {
      signal.throwIfAborted();
      const options = { signal, headers: { 'Accept-Encoding': 'identity' } };
      const req = secure
        ? httpsRequest(target, { ...options, agent })
        : request({ ...options, hostname: '127.0.0.1', port, path: target.href, agent: false,
          headers: { ...options.headers, Host: target.host } });
      req.once('error', reject);
      req.once('response', (response) => {
        response.on('error', () => {});
        resolve({ response, close: () => { response.destroy(); req.destroy(); dispose(); } });
      });
      req.end();
    });
  } catch (error) {
    dispose();
    throw error;
  }
}
