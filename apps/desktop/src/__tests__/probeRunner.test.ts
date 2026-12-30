import { createServer as httpServer, type RequestListener } from 'node:http';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDefaultSettings, type ProxyNode, type TestBatchProgress } from '@prismflow/core';
import { describe, expect, it, vi } from 'vitest';
import { allocateProbePorts, ProbeRunner } from '../main/services/probeRunner';
import { closeServer, listen } from './fixtures';

const node = (id: string, port: number): ProxyNode => ({
  id, name: id, port, protocol: 'http', server: '127.0.0.1', groupId: 'manual', createdAt: 0, updatedAt: 0,
});
const synthetic = (count: number) => Array.from({ length: count }, (_, i) => node(String(i), 10808));

function proxyStub(handle: RequestListener, onConnect?: (authority: string, firstByte: number) => void) {
  const stop = vi.fn();
  const selected = new Map<number, string>();
  const switches: Array<[string, string]> = [];
  const versions = vi.fn();
  const start = vi.fn(async (config: string, ports: number[]) => {
    const { inbounds, experimental } = JSON.parse(config) as {
      inbounds: { listen: string; listen_port: number }[];
      experimental: { clash_api: { external_controller: string; secret: string } };
    };
    const workers = ports.slice(0, -1);
    const apiPort = ports[workers.length];
    const { external_controller, secret } = experimental.clash_api;
    expect(external_controller).toBe(`127.0.0.1:${apiPort}`);
    expect(secret).toBeTruthy();
    expect(inbounds.map((inbound) => inbound.listen_port)).toEqual(workers);
    expect(inbounds.every((inbound) => inbound.listen === '127.0.0.1')).toBe(true);
    const api = httpServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${secret}`) { res.writeHead(401).end(); return; }
      if (req.method === 'GET' && req.url === '/version') {
        versions();
        res.end('{}');
        return;
      }
      const path = req.url?.match(/^\/proxies\/(probe-sel-(\d+))$/);
      if (req.method !== 'PUT' || !path) { res.writeHead(400).end(); return; }
      let body = '';
      req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk; });
      req.on('end', () => {
        const { name } = JSON.parse(body) as { name: string };
        selected.set(workers[Number(path[2])], name);
        switches.push([path[1], name]);
        res.writeHead(204).end();
      });
    });
    await listen(api, apiPort);
    const servers = await Promise.all(workers.map(async (port) => {
      const server = httpServer(handle);
      server.on('connect', (req, socket, head) => {
        socket.on('error', () => {});
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const respond = (data: Buffer) => {
          onConnect?.(req.url ?? '', data[0]);
          socket.end('fixture closes during TLS handshake');
        };
        if (head.length) respond(head);
        else socket.once('data', respond);
      });
      await listen(server, port);
      return server;
    }));
    servers.push(api);
    let resolve!: () => void;
    const closed = new Promise<Record<string, never>>((finish) => { resolve = () => finish({}); });
    return {
      closed,
      async stop() {
        stop();
        for (const server of servers) server.closeAllConnections();
        await Promise.all(servers.map(closeServer));
        resolve();
      },
    };
  });
  return { runner: new ProbeRunner(start), start, stop, selected, switches, versions };
}

describe('ProbeRunner', () => {
  it('allocates unique loopback ports and releases reservations for the process', async () => {
    const ports = await allocateProbePorts(4);
    expect(new Set(ports).size).toBe(4);
    await Promise.all(ports.map((port) => listen(createServer(), port)));
  });

  it('reports native TCP results with progress and cancellation', async () => {
    const port = await listen(createServer((socket) => socket.end()));
    const [unused] = await allocateProbePorts(1);
    const runner = new ProbeRunner(vi.fn());
    const progress: TestBatchProgress[] = [];
    expect(runner.hasActiveTests()).toBe(false);
    const batch = runner.testTcping([node('reachable', port), node('unreachable', unused)], 500, 2,
      (event) => progress.push(event));
    expect(runner.hasActiveTests()).toBe(true);
    const result = await batch;
    expect(runner.hasActiveTests()).toBe(false);
    expect(result[0]).toMatchObject({ nodeId: 'reachable', kind: 'tcping', latencyMs: expect.any(Number) });
    expect(result[0]).not.toHaveProperty('error');
    expect(result[1]).toMatchObject({ nodeId: 'unreachable', latencyMs: -1 });
    expect(progress.map(({ completed, total }) => [completed, total])).toEqual([[1, 2], [2, 2]]);

    const cancelled = await runner.testTcping([node('first', port), node('second', port)], 500, 1,
      () => { void runner.cancelTests(); });
    expect(runner.hasActiveTests()).toBe(false);
    expect(cancelled.map(({ nodeId }) => nodeId)).toEqual(['first']);
  });

  it('uses eight selectors and one controller for 48 nodes without reusing sockets between nodes', async () => {
    const requests = new Map<string, unknown[]>();
    const { runner, start, stop, selected, versions, switches } = proxyStub((req, res) => {
      const tag = selected.get(req.socket.localPort!) ?? 'unselected';
      requests.set(tag, [...(requests.get(tag) ?? []), req.socket]);
      res.writeHead(204).end();
    });
    const nodes = synthetic(48);
    const results = await runner.testRealDelay(nodes, { ...createDefaultSettings(), delayTestConcurrency: 8 });
    expect(start).toHaveBeenCalledOnce();
    expect(new Set(start.mock.calls[0][1]).size).toBe(9);
    expect(versions).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(results.map(({ nodeId }) => nodeId)).toEqual(nodes.map(({ id }) => id));
    expect(results.every((result) => !result.error)).toBe(true);
    expect(new Set(switches.map(([selector]) => selector))).toEqual(
      new Set(Array.from({ length: 8 }, (_, i) => `probe-sel-${i}`)),
    );
    expect(switches.map(([, tag]) => tag).sort()).toEqual(nodes.map((_, i) => `probe-node-${i + 1}`).sort());
    expect(requests.size).toBe(nodes.length);
    expect(new Set([...requests.values()].flat()).size).toBe(nodes.length);
    for (const [tag, sockets] of requests) {
      expect(tag).toMatch(/^probe-node-/);
      expect(sockets).toHaveLength(2);
      expect(sockets[0]).toBe(sockets[1]);
    }
  });

  it('keeps selector positions when a skipped entry repeats a valid ID', async () => {
    const { runner, start, switches } = proxyStub((_req, res) => { res.writeHead(204).end(); });
    const nodes = [node('repeat', 0), node('repeat', 1080), node('last', 1081)];
    const results = await runner.testRealDelay(nodes, { ...createDefaultSettings(), delayTestConcurrency: 8 });
    expect(start.mock.calls[0][1]).toHaveLength(3);
    expect(results.map(({ error }) => !!error)).toEqual([true, false, false]);
    expect(switches.map(([, tag]) => tag).sort()).toEqual(['probe-node-2', 'probe-node-3']);
  });

  it('uses two ports for serial speed tests and isolates one failed switch', async () => {
    const handle = vi.fn<RequestListener>((_req, res) => { res.end('mock'); });
    const { start, stop } = proxyStub(handle);
    const select = vi.fn(async (_endpoint: unknown, _selector: string, tag: string) => {
      if (tag === 'probe-node-2') throw new Error('selector unavailable');
    });
    const runner = new ProbeRunner(start, undefined, select);
    const results = await runner.testDownloadSpeed(synthetic(4), {
      ...createDefaultSettings(), speedTestConcurrency: 1, speedTestUrl: 'http://example.com/download',
    });
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0][1]).toHaveLength(2);
    expect(select.mock.calls.map(([, selector, tag]) => [selector, tag])).toEqual(
      [1, 2, 3, 4].map((i) => ['probe-sel-0', `probe-node-${i}`]),
    );
    expect(handle).toHaveBeenCalledTimes(3);
    expect(results.map((result) => result.error)).toEqual([undefined, 'selector unavailable', undefined, undefined]);
    expect(results[1]).toMatchObject({ nodeId: '1', bytesPerSecond: 0 });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('aborts outstanding selector switches and releases the core without starting more work', async () => {
    const handle = vi.fn();
    const { start, stop } = proxyStub(handle);
    const select = vi.fn((_endpoint: unknown, _selector: string, _tag: string, signal: AbortSignal) =>
      new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
    const ready = vi.fn(async () => true);
    const runner = new ProbeRunner(start, undefined, select, ready);
    const progress = vi.fn();
    const batch = runner.testRealDelay(synthetic(300), { ...createDefaultSettings(), delayTestConcurrency: 2 }, progress);
    await expect.poll(() => select.mock.calls.length).toBe(2);
    await runner.cancelTests();
    expect(await batch).toEqual([]);
    expect(handle).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('limits a pool to 256 nodes and 32 workers, trimming workers for the final chunk', async () => {
    const start = vi.fn(async (_config: string, _ports: number[]) => { throw new Error('fixture launch'); });
    const resolveInterface = vi.fn<() => Promise<string>>().mockResolvedValueOnce('Ethernet').mockResolvedValueOnce('Wi-Fi');
    const runner = new ProbeRunner(start, undefined, undefined, undefined, resolveInterface);
    const results = await runner.testRealDelay(synthetic(258), { ...createDefaultSettings(), delayTestConcurrency: 70 });
    expect(results).toHaveLength(258);
    expect(start.mock.calls.map(([, ports]) => ports.length)).toEqual([33, 3]);
    expect(start.mock.calls.map(([json]) => JSON.parse(json).route.default_interface)).toEqual(['Ethernet', 'Wi-Fi']);
    const secrets = start.mock.calls.map(([json]) => JSON.parse(json).experimental.clash_api.secret);
    expect(secrets[0]).not.toBe(secrets[1]);
  });

  it('measures HTTP response-header timing through the proxy with bounded concurrency', async () => {
    let running = 0;
    let peak = 0;
    const urls: string[] = [];
    const { runner, stop } = proxyStub(async (req, res) => {
      urls.push(req.url ?? '');
      peak = Math.max(peak, ++running);
      await sleep(35);
      running--;
      res.writeHead(204).end();
    });
    const delayTestUrl = 'http://example.com:8080/generate_204?test=1';
    const updates: TestBatchProgress[] = [];
    const result = await runner.testRealDelay(synthetic(5), {
      ...createDefaultSettings(), delayTestUrl, delayTestConcurrency: 2,
    }, (event) => updates.push(event));
    expect(peak).toBe(2);
    expect(urls).toEqual(Array(10).fill(delayTestUrl));
    result.forEach((entry) => {
      expect(entry.kind).toBe('realDelay');
      expect(entry.kind === 'realDelay' && entry.latencyMs).toBeGreaterThanOrEqual(30);
    });
    expect(updates.map(({ completed }) => completed)).toEqual([1, 2, 3, 4, 5]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([204, 503])('reuses the warm socket and handles the measured HTTP %s response', async (status) => {
    const sockets: unknown[] = [];
    const { runner } = proxyStub(async (req, res) => {
      sockets.push(req.socket);
      if (sockets.length === 1) {
        await sleep(250);
        res.writeHead(200).end('warm-up body');
      } else {
        res.writeHead(status).end();
      }
    });
    const [result] = await runner.testRealDelay(synthetic(1), createDefaultSettings());
    expect(sockets).toHaveLength(2);
    expect(sockets[1]).toBe(sockets[0]);
    expect(result).toMatchObject({ kind: 'realDelay', latencyMs: expect.any(Number) });
    if (result.kind !== 'realDelay') throw new Error('Expected real delay');
    if (status === 204) expect(result.latencyMs).toBeLessThan(200);
    else expect(result.latencyMs).toBeGreaterThanOrEqual(230);
  });

  it('skips TCP sockets for all UDP-only nodes', async () => {
    const socket = vi.fn((connection) => connection.destroy());
    const port = await listen(createServer(socket));
    const runner = new ProbeRunner(vi.fn());
    const nodes = [
      { ...node('hy2', port), protocol: 'hysteria2', password: 'mock' },
      { ...node('tuic', port), protocol: 'tuic', uuid: 'mock', password: 'mock' },
      { ...node('wg', port), protocol: 'wireguard', privateKey: 'mock', peerPublicKey: 'mock', localAddress: [] },
    ] satisfies ProxyNode[];
    expect(await runner.testTcping(nodes, 500, 2)).toEqual(nodes.map(({ id }) => ({
      nodeId: id, kind: 'tcping', latencyMs: 0, unsupported: true,
    })));
    expect(socket).not.toHaveBeenCalled();
  });

  it('uses CONNECT for HTTPS and attempts TLS through the established tunnel', async () => {
    const connect = vi.fn();
    const { runner, stop } = proxyStub((_req, res) => res.writeHead(500).end(), connect);
    const result = await runner.testRealDelay(synthetic(1), {
      ...createDefaultSettings(), delayTestUrl: 'https://example.com:8443/generate_204', delayTestTimeoutMs: 500,
    });
    expect(connect).toHaveBeenCalledWith('example.com:8443', 0x16);
    expect(result[0]).toMatchObject({ kind: 'realDelay', latencyMs: -1, error: expect.any(String) });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('streams download bytes and computes average and peak throughput', async () => {
    const { runner, stop } = proxyStub(async (_req, res) => {
      res.write(Buffer.alloc(8192));
      await sleep(35);
      res.end(Buffer.alloc(16384));
    });
    const progress = vi.fn();
    const [result] = await runner.testDownloadSpeed(synthetic(1), {
      ...createDefaultSettings(), speedTestUrl: 'http://example.com/download',
    }, progress);
    expect(result.kind).toBe('speed');
    if (result.kind !== 'speed') throw new Error('Expected throughput');
    expect(result.bytesDownloaded).toBe(24576);
    expect(result.bytesPerSecond).toBeGreaterThan(0);
    expect(result.peakBytesPerSecond).toBeGreaterThanOrEqual(result.bytesPerSecond);
    expect(progress).toHaveBeenCalledWith({ kind: 'speed', completed: 1, total: 1, result });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('forwards Hysteria2 bandwidth settings to speed and delay probe configs', async () => {
    const launch = vi.fn(async (_config: string) => { throw new Error('fixture stops before launch'); });
    const runner = new ProbeRunner(launch, async () => 'modern');
    const hysteria2 = { ...node('hy2', 443), protocol: 'hysteria2', password: 'fixture' } satisfies ProxyNode;
    const settings = { ...createDefaultSettings(), hysteria2DefaultUpMbps: 50, hysteria2DefaultDownMbps: 0 };
    await runner.testDownloadSpeed([hysteria2], settings);
    await runner.testRealDelay([hysteria2], settings);

    expect(launch).toHaveBeenCalledTimes(2);
    for (const [config] of launch.mock.calls) {
      const { outbounds } = JSON.parse(config) as { outbounds: Record<string, unknown>[] };
      expect(outbounds.find(({ type }) => type === 'hysteria2')).toMatchObject({ up_mbps: 50 });
      expect(outbounds.find(({ type }) => type === 'hysteria2')).not.toHaveProperty('down_mbps');
    }
  });

  it.each(['testRealDelay', 'testDownloadSpeed'] as const)('passes interface, DNS and IPv6 settings to %s', async (method) => {
    const { start } = proxyStub((_req, res) => { res.end('mock'); });
    const runner = new ProbeRunner(start, async () => 'modern', undefined, undefined, async () => '  Ethernet 2  ');
    const [result] = await runner[method](synthetic(1), {
      ...createDefaultSettings(), dnsDirect: 'https://192.0.2.1/dns-query', ipv6Enabled: true,
      delayTestUrl: 'http://example.com/delay', speedTestUrl: 'http://example.com/download',
    });
    expect(result.error).toBeUndefined();
    expect(JSON.parse(start.mock.calls[0][0])).toMatchObject({
      route: {
        default_interface: 'Ethernet 2',
        default_domain_resolver: { server: 'dns-direct', strategy: 'prefer_ipv4' },
      },
      dns: {
        strategy: 'prefer_ipv4',
        servers: [{ type: 'https', tag: 'dns-direct', server: '192.0.2.1', path: '/dns-query' }],
      },
    });
  });

  it.each(['sync', 'async'])('completes probes after a %s lookup failure or a blank name', async (failure) => {
    const { start } = proxyStub((_req, res) => { res.end('mock'); });
    const resolveInterface = vi.fn(async () => '   ').mockImplementationOnce(() => {
      if (failure === 'sync') throw new Error('lookup failed');
      return Promise.reject(new Error('lookup failed'));
    });
    const runner = new ProbeRunner(start, async () => 'modern', undefined, undefined, resolveInterface);
    const settings = {
      ...createDefaultSettings(), dnsDirect: 'https://192.0.2.1/dns-query',
      delayTestUrl: 'http://example.com/delay', speedTestUrl: 'http://example.com/download',
    };
    const [delay] = await runner.testRealDelay(synthetic(1), settings);
    const [speed] = await runner.testDownloadSpeed(synthetic(1), settings);
    expect(delay).toMatchObject({ kind: 'realDelay', latencyMs: expect.any(Number) });
    expect(delay.error).toBeUndefined();
    expect(speed).toMatchObject({ kind: 'speed', bytesDownloaded: 4 });
    expect(resolveInterface).toHaveBeenCalledTimes(2);
    for (const [json] of start.mock.calls) {
      const config = JSON.parse(json);
      expect(config.route).not.toHaveProperty('default_interface');
      expect(config.route.default_domain_resolver).toBe('dns-local');
      expect(config.dns.servers).toEqual([{ type: 'local', tag: 'dns-local' }]);
    }
  });

  it('excludes the ramp, computes a 500 ms sliding peak, and closes an unfinished download at eight seconds', async () => {
    const close = vi.fn();
    const rampBytes = 1024;
    const burstBytes = 16_384;
    const { runner, stop } = proxyStub(async (_req, res) => {
      res.once('close', close);
      res.write(Buffer.alloc(rampBytes));
      await sleep(1_400);
      res.write(Buffer.alloc(burstBytes));
      await sleep(150);
      res.write(Buffer.alloc(burstBytes));
    });

    const [result] = await runner.testDownloadSpeed(synthetic(1), {
      ...createDefaultSettings(), speedTestUrl: 'http://example.com/stream', speedTestTimeoutMs: 9_500,
    });

    expect(result).toEqual({
      nodeId: '0', kind: 'speed', bytesDownloaded: rampBytes + burstBytes * 2,
      bytesPerSecond: Math.round(burstBytes * 2 / 6.8), peakBytesPerSecond: burstBytes * 4,
    });
    await expect.poll(() => close.mock.calls.length).toBe(1);
    expect(stop).toHaveBeenCalledOnce();
  }, 11_000);

  it('reports partial throughput on timeout and cancels stalled batches before emitting results', async () => {
    let captured = 0;
    const { runner, stop } = proxyStub((_req, res) => {
      captured++;
      res.write(Buffer.alloc(8192));
    });
    const settings = { ...createDefaultSettings(), speedTestUrl: 'http://example.com/stream' };
    const [result] = await runner.testDownloadSpeed(synthetic(1), { ...settings, speedTestTimeoutMs: 150 });
    expect(result).toMatchObject({ kind: 'speed', bytesDownloaded: 8192, bytesPerSecond: expect.any(Number) });
    expect(result).not.toHaveProperty('error');
    const progress = vi.fn();
    const batch = runner.testDownloadSpeed(synthetic(3), { ...settings, speedTestConcurrency: 1 }, progress);
    await expect.poll(() => captured).toBe(2);
    await runner.cancelTests();
    expect(await batch).toEqual([]);
    expect(progress).not.toHaveBeenCalled();
    expect(captured).toBe(2);
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('emits setup errors for every node when a probe core cannot start', async () => {
    const runner = new ProbeRunner(async () => { throw new Error('core unavailable'); });
    const progress = vi.fn();
    const result = await runner.testRealDelay(synthetic(2), createDefaultSettings(), progress);
    expect(result.map((entry) => entry.error)).toEqual(['core unavailable', 'core unavailable']);
    expect(progress).toHaveBeenCalledTimes(2);
  });

  it('isolates an unsupported VLESS node while still testing healthy peers in the same batch', async () => {
    const { runner } = proxyStub((_req, res) => { res.writeHead(204).end(); });
    const badVless: ProxyNode = {
      id: 'bad-vless', name: 'Bad', protocol: 'vless', server: '192.0.2.1', port: 443,
      groupId: 'manual', uuid: '00000000-0000-4000-8000-000000000001', encryption: 'unsupported',
      createdAt: 1, updatedAt: 1,
    };
    const healthy = node('ok', 1080);
    const results = await runner.testRealDelay([badVless, healthy], {
      ...createDefaultSettings(), delayTestUrl: 'http://example.com/generate_204',
    });
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ nodeId: 'bad-vless', kind: 'realDelay', latencyMs: -1, error: expect.stringMatching(/VLESS/i) });
    expect(results[1]).toMatchObject({ nodeId: 'ok', kind: 'realDelay' });
    expect(results[1].error).toBeUndefined();
  });

  it('rejects empty 204 or zero-byte 200 responses during speed tests', async () => {
    const { runner } = proxyStub((_req, res) => { res.writeHead(204).end(); });
    const [result] = await runner.testDownloadSpeed(synthetic(1), {
      ...createDefaultSettings(), speedTestUrl: 'http://example.com/empty',
    });
    expect(result).toMatchObject({ kind: 'speed', bytesPerSecond: 0, error: expect.stringMatching(/empty response/i) });
  });
});
