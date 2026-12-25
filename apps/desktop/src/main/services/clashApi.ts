import { setTimeout as sleep } from 'node:timers/promises';
import type { ActiveConnection, LogEntry, RoutingMode, TrafficTick } from '@prismflow/core';
import type { ClashEndpoint } from './coreProcess';

interface Connection {
  id: string;
  metadata?: {
    host?: string; destinationIP?: string; destinationPort?: string | number; network?: string;
    process?: string; processPath?: string;
  };
  rule?: string;
  rulePayload?: string;
  chains?: string[];
  upload?: number;
  download?: number;
  start?: string;
}

function mapConnection(entry: Connection): ActiveConnection {
  const meta = entry.metadata;
  const address = meta?.destinationIP || meta?.host || '';
  const host = address.includes(':') ? `[${address}]` : address;
  return {
    id: entry.id, host: meta?.host || undefined,
    destination: meta?.destinationPort ? `${host}:${meta.destinationPort}` : host,
    network: meta?.network, processName: meta?.process || meta?.processPath,
    rule: [entry.rule, entry.rulePayload].filter(Boolean).join(': ') || undefined,
    chains: entry.chains ?? [], upload: entry.upload ?? 0, download: entry.download ?? 0,
    startedAt: Date.parse(entry.start ?? '') || 0,
  };
}

export class ClashApiClient {
  private readonly base: string;
  private readonly headers: Record<string, string>;

  constructor({ port, secret }: ClashEndpoint) {
    this.base = `http://127.0.0.1:${port}`;
    this.headers = secret ? { Authorization: `Bearer ${secret}` } : {};
  }

  private async request(path: string, method: string, signal: AbortSignal, data?: Record<string, string>): Promise<Response> {
    const response = await fetch(this.base + path, {
      method, signal, redirect: 'error',
      headers: data ? { ...this.headers, 'Content-Type': 'application/json' } : this.headers,
      body: data ? JSON.stringify(data) : undefined,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Clash API returned HTTP ${response.status}`);
    }
    return response;
  }

  async ready(signal: AbortSignal): Promise<boolean> {
    const response = await this.request('/version', 'GET', AbortSignal.any([signal, AbortSignal.timeout(500)]));
    await response.body?.cancel();
    return response.ok;
  }

  async selectProxy(group: string, name: string, signal?: AbortSignal): Promise<void> {
    if (!group.trim() || group === '.' || group === '..' || !name.trim()) throw new Error('Invalid proxy group or name');
    const timeout = AbortSignal.timeout(5000);
    const response = await this.request(`/proxies/${encodeURIComponent(group)}`, 'PUT',
      signal ? AbortSignal.any([signal, timeout]) : timeout, { name });
    await response.body?.cancel();
  }

  async patchMode(mode: RoutingMode): Promise<void> {
    const response = await this.request('/configs', 'PATCH', AbortSignal.timeout(5000), {
      mode: mode[0].toUpperCase() + mode.slice(1),
    });
    await response.body?.cancel();
  }

  async getConnections(): Promise<ActiveConnection[]> {
    const response = await this.request('/connections', 'GET', AbortSignal.timeout(5000));
    const data = await response.json() as { connections?: Connection[] | null };
    return (data.connections ?? []).map(mapConnection);
  }

  async closeConnection(id: string): Promise<void> {
    if (!id || id === '.' || id === '..' || /[/\\]/.test(id)) throw new Error('Invalid connection ID');
    await this.close(`/connections/${encodeURIComponent(id)}`);
  }

  async closeAllConnections(): Promise<void> {
    await this.close('/connections');
  }

  private async close(path: string): Promise<void> {
    const response = await this.request(path, 'DELETE', AbortSignal.timeout(5000));
    await response.body?.cancel();
  }

  streamTraffic(listener: (tick: TrafficTick) => void, signal: AbortSignal): Promise<void> {
    let upTotal = 0;
    let downTotal = 0;
    return this.stream('/traffic', (data: { up?: number; down?: number; upTotal?: number; downTotal?: number }) => {
      const upBps = data.up ?? 0;
      const downBps = data.down ?? 0;
      upTotal = data.upTotal ?? upTotal + upBps;
      downTotal = data.downTotal ?? downTotal + downBps;
      listener({ upBps, downBps, upTotal, downTotal });
    }, signal);
  }

  streamLogs(listener: (entry: LogEntry) => void, signal: AbortSignal): Promise<void> {
    return this.stream('/logs?level=info', (data: { type?: string; payload?: string }) => {
      const level = (['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'panic'] as const)
        .find((item) => item === data.type || (item === 'warn' && data.type === 'warning')) ?? 'info';
      if (typeof data.payload === 'string') listener({ level, message: data.payload, timestamp: Date.now() });
    }, signal);
  }

  private async stream<T>(path: string, listener: (data: T) => void, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const response = await this.request(path, 'GET', signal);
        if (!response.body) throw new Error('Clash stream has no response body');
        let buffer = '';
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          buffer += chunk;
          let newline: number;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line) listener(JSON.parse(line) as T);
          }
          if (buffer.length > 1024 * 1024) throw new Error('Clash stream line is too large');
        }
        if (buffer.trim() && !signal.aborted) listener(JSON.parse(buffer) as T);
      } catch {
        // Reopen the stream when the local API drops the connection.
      }
      if (!signal.aborted) await sleep(1000, undefined, { signal }).catch(() => {});
    }
  }
}
