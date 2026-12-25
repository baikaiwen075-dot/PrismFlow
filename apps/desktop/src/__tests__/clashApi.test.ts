import { createServer } from 'node:http';
import type { LogEntry, TrafficTick } from '@prismflow/core';
import { describe, expect, it } from 'vitest';
import { ClashApiClient } from '../main/services/clashApi';
import { listen } from './fixtures';

describe('ClashApiClient', () => {
  it('maps connections and closes an encoded ID or all connections with bearer auth', async () => {
    const requests: string[] = [];
    const port = await listen(createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer fake-secret') { res.writeHead(401).end(); return; }
      requests.push(`${req.method} ${req.url}`);
      if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
      res.end(JSON.stringify({ connections: [{ id: 'fake id?', metadata: { host: 'example.com', destinationIP: '::1',
        destinationPort: '443', network: 'tcp', processPath: 'app.exe' }, rule: 'Domain', rulePayload: 'example.com',
        chains: ['proxy'], upload: 1, download: 2, start: '2026-01-01T00:00:00Z' }] }));
    }));
    const client = new ClashApiClient({ port, secret: 'fake-secret' });
    expect(await client.getConnections()).toEqual([{
      id: 'fake id?', host: 'example.com', destination: '[::1]:443', network: 'tcp', processName: 'app.exe',
      rule: 'Domain: example.com', chains: ['proxy'], upload: 1, download: 2, startedAt: Date.UTC(2026, 0, 1),
    }]);
    await client.closeConnection('fake id?');
    await client.closeAllConnections();
    expect(requests).toEqual(['GET /connections', 'DELETE /connections/fake%20id%3F', 'DELETE /connections']);
    await expect(new ClashApiClient({ port }).getConnections()).rejects.toThrow('401');
  });

  it('selects encoded proxy groups and patches modes using authenticated JSON requests', async () => {
    const requests: unknown[] = [];
    const port = await listen(createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer mock') { res.writeHead(401).end('Unauthorized'); return; }
      if (req.headers['content-type'] !== 'application/json') { res.writeHead(415).end(); return; }
      let body = '';
      req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk; });
      req.on('end', () => {
        requests.push([req.method, req.url, JSON.parse(body)]);
        res.writeHead(req.method === 'PATCH' ? 204 : 200).end();
      });
    }));
    const client = new ClashApiClient({ port, secret: 'mock' });
    await client.selectProxy('proxy /?', 'node-1');
    for (const mode of ['rule', 'direct', 'global'] as const) await client.patchMode(mode);
    await expect(client.selectProxy(' ', 'node-1')).rejects.toThrow('Invalid proxy');
    await expect(client.selectProxy('proxy', '')).rejects.toThrow('Invalid proxy');
    await expect(client.selectProxy('..', 'node-1')).rejects.toThrow('Invalid proxy');
    await expect(new ClashApiClient({ port }).patchMode('rule')).rejects.toThrow('401');
    await expect(new ClashApiClient({ port }).selectProxy('proxy', 'node-1')).rejects.toThrow('401');
    expect(requests).toEqual([
      ['PUT', '/proxies/proxy%20%2F%3F', { name: 'node-1' }],
      ['PATCH', '/configs', { mode: 'Rule' }],
      ['PATCH', '/configs', { mode: 'Direct' }],
      ['PATCH', '/configs', { mode: 'Global' }],
    ]);
  });

  it('streams fragmented traffic and logs and stops both subscriptions on abort', async () => {
    const closed: string[] = [];
    const server = createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer mock') { res.writeHead(401).end(); return; }
      res.once('close', () => closed.push(req.url ?? ''));
      if (req.url === '/traffic') {
        res.write('{"up":5,');
        res.write('"down":7}\r\n{"up":2,"down":3}\n{"up":1,"down":1,"upTotal":43,"downTotal":53}\n');
      } else {
        res.write('{"type":"warning","payload":"sample"}\n');
      }
    });
    const port = await listen(server);
    const client = new ClashApiClient({ port, secret: 'mock' });
    const traffic: TrafficTick[] = [];
    const logs: LogEntry[] = [];
    const controller = new AbortController();
    const done = () => { if (traffic.length === 3 && logs.length === 1) controller.abort(); };
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      await Promise.all([
        client.streamTraffic((tick) => { traffic.push(tick); done(); }, controller.signal),
        client.streamLogs((entry) => { logs.push(entry); done(); }, controller.signal),
      ]);
      expect(traffic).toEqual([
        { upBps: 5, downBps: 7, upTotal: 5, downTotal: 7 },
        { upBps: 2, downBps: 3, upTotal: 7, downTotal: 10 },
        { upBps: 1, downBps: 1, upTotal: 43, downTotal: 53 },
      ]);
      expect(logs).toEqual([{ level: 'warn', message: 'sample', timestamp: expect.any(Number) }]);
      await expect.poll(() => closed.sort()).toEqual(['/logs?level=info', '/traffic']);
    } finally {
      clearTimeout(timer);
      server.closeAllConnections();
    }
  });
});
