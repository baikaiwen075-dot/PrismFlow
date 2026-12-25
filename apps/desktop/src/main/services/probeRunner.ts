import { createConnection, createServer, type Server } from 'node:net';
import { performance } from 'node:perf_hooks';
import { finished } from 'node:stream/promises';
import {
  buildProbeBatchConfig, isUdpOnlyProtocol,
  type AppSettings, type NodeTestKind, type NodeTestResult, type ProxyNode,
  type SingBoxConfigOptions, type TestBatchProgress,
} from '@prismflow/core';
import { launchCore, portReady, waitForCore, type RunningCore } from './coreProcess';
import { createProxyClient } from './proxyHttp';

type Progress = (event: TestBatchProgress) => void;
type Launch = (configJson: string, ports: number[], signal: AbortSignal) => Promise<RunningCore>;
const maxBatchPorts = 32;

function duration(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) throw new Error('Probe timeout must be positive');
  return Math.min(Math.ceil(ms), 2_147_483_647);
}

function tcpLatency(node: ProxyNode, signal: AbortSignal): Promise<number> {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = createConnection({ host: node.server, port: node.port, signal });
    socket.once('connect', () => {
      const elapsed = performance.now() - start;
      socket.destroy();
      resolve(Math.max(1, Math.round(elapsed)));
    });
    socket.once('error', (error) => { socket.destroy(); reject(error); });
  });
}

export async function allocateProbePorts(count: number): Promise<number[]> {
  const reservations: Server[] = [];
  try {
    const ports: number[] = [];
    for (let index = 0; index < count; index++) {
      const server = createServer((socket) => socket.destroy());
      reservations.push(server);
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          if (!address || typeof address === 'string') reject(new Error('Could not allocate a probe port'));
          else resolve(address.port);
        });
      });
      ports.push(port);
    }
    return ports;
  } finally {
    await Promise.all(reservations.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
}

function failed(kind: NodeTestKind, nodeId: string, error: unknown): NodeTestResult {
  const message = error instanceof Error ? error.message : String(error);
  return kind === 'speed' ? {
    nodeId, kind, error: message, bytesPerSecond: 0, peakBytesPerSecond: 0, bytesDownloaded: 0,
  } : { nodeId, kind, error: message, latencyMs: -1 };
}

async function throughProxy(
  kind: 'realDelay' | 'speed', nodeId: string, port: number, url: string, timeoutMs: number, signal: AbortSignal,
): Promise<NodeTestResult> {
  const proxy = createProxyClient(port);
  const probeSignal = (timeout: AbortSignal) => AbortSignal.any([signal, timeout]);
  try {
    if (kind === 'realDelay') {
      const measure = async (warmUp: boolean) => {
        const started = performance.now();
        const reply = await proxy.get(url, probeSignal(AbortSignal.timeout(timeoutMs)));
        const latency = Math.max(1, Math.round(performance.now() - started));
        try {
          if (warmUp) {
            reply.response.resume();
            await finished(reply.response, { cleanup: true });
          }
          return latency;
        } finally {
          reply.close();
        }
      };
      const warmUp = await measure(true);
      const latencyMs = await measure(false).catch(() => {
        signal.throwIfAborted();
        return warmUp;
      });
      return { nodeId, kind, latencyMs };
    }

    const timeout = AbortSignal.timeout(timeoutMs);
    const reply = await proxy.get(url, probeSignal(timeout));
    let bytesDownloaded = 0;
    let sustainedBytes = 0;
    let peakBytes = 0;
    let windowBytes = 0;
    let firstSample = 0;
    const samples: { elapsed: number; bytes: number }[] = [];
    const bodyStart = performance.now();
    const windowMs = Math.min(timeoutMs, 8_000);
    const rampMs = 1_200;
    const peakWindowMs = 500;
    const rate = (bytes: number, elapsed: number) => Math.round(bytes * 1000 / Math.max(1, elapsed));
    let windowEnded = false;
    const timer = setTimeout(() => {
      windowEnded = true;
      reply.close();
    }, windowMs);
    try {
      for await (const chunk of reply.response) {
        const elapsed = performance.now() - bodyStart;
        if (elapsed >= windowMs) {
          windowEnded = true;
          break;
        }
        const bytes = (chunk as Buffer).length;
        bytesDownloaded += bytes;
        if (elapsed >= rampMs) sustainedBytes += bytes;
        while (firstSample < samples.length && elapsed - samples[firstSample].elapsed >= peakWindowMs) {
          windowBytes -= samples[firstSample++].bytes;
        }
        samples.push({ elapsed, bytes });
        windowBytes += bytes;
        peakBytes = Math.max(peakBytes, windowBytes);
      }
    } catch (error) {
      if (signal.aborted || (!windowEnded && !timeout.aborted)) throw error;
    } finally {
      clearTimeout(timer);
      reply.close();
    }
    if (bytesDownloaded === 0) {
      throw new Error(windowEnded || timeout.aborted
        ? 'Download timed out before receiving data'
        : 'Speed test endpoint returned an empty response');
    }
    const elapsed = windowEnded ? windowMs : Math.min(windowMs, performance.now() - bodyStart);
    const bytesPerSecond = elapsed > 2_000 ? rate(sustainedBytes, elapsed - rampMs) : rate(bytesDownloaded, elapsed);
    const peakBytesPerSecond = rate(peakBytes, Math.min(elapsed, peakWindowMs));
    return { nodeId, kind, bytesDownloaded, bytesPerSecond, peakBytesPerSecond };
  } finally {
    proxy.close();
  }
}

export class ProbeRunner {
  private readonly active = new Map<AbortController, Promise<NodeTestResult[]>>();

  constructor(
    private readonly launch: Launch,
    private readonly schema: () => Promise<SingBoxConfigOptions['schema']> = async () => '1.11',
  ) {}

  hasActiveTests(): boolean { return this.active.size > 0; }

  async cancelTests(): Promise<void> {
    const active = [...this.active];
    for (const [controller] of active) controller.abort();
    await Promise.allSettled(active.map(([, batch]) => batch));
  }

  testTcping(nodes: ProxyNode[], timeoutMs: number, concurrency: number, progress?: Progress): Promise<NodeTestResult[]> {
    const timeout = duration(timeoutMs);
    return this.run(nodes, 'tcping', progress, (signal, emit) => this.pool(nodes, concurrency, signal, emit, 'tcping',
      async (node) => isUdpOnlyProtocol(node.protocol)
        ? { nodeId: node.id, kind: 'tcping', latencyMs: 0, unsupported: true }
        : { nodeId: node.id, kind: 'tcping',
          latencyMs: await tcpLatency(node, AbortSignal.any([signal, AbortSignal.timeout(timeout)])) }));
  }

  testRealDelay(nodes: ProxyNode[], settings: AppSettings, progress?: Progress): Promise<NodeTestResult[]> {
    return this.proxyBatch('realDelay', nodes, settings.delayTestUrl, duration(settings.delayTestTimeoutMs),
      settings.delayTestConcurrency, settings, progress);
  }

  testDownloadSpeed(nodes: ProxyNode[], settings: AppSettings, progress?: Progress): Promise<NodeTestResult[]> {
    return this.proxyBatch('speed', nodes, settings.speedTestUrl, duration(settings.speedTestTimeoutMs),
      settings.speedTestConcurrency, settings, progress);
  }

  private proxyBatch(
    kind: 'realDelay' | 'speed', nodes: ProxyNode[], url: string, timeoutMs: number, concurrency: number,
    settings: AppSettings, progress?: Progress,
  ): Promise<NodeTestResult[]> {
    return this.run(nodes, kind, progress, async (signal, emit) => {
      const schema = nodes.length ? await this.schema() : undefined;
      for (let index = 0; index < nodes.length && !signal.aborted; index += maxBatchPorts) {
        const chunk = nodes.slice(index, index + maxBatchPorts);
        let core: RunningCore | undefined;
        let ports: number[] = [];
        let runnable: Array<{ node: ProxyNode; offset: number }> = [];
        try {
          signal.throwIfAborted();
          const built = buildProbeBatchConfig({
            nodes: chunk, startPort: 1, schema,
            hysteria2DefaultUpMbps: settings.hysteria2DefaultUpMbps,
            hysteria2DefaultDownMbps: settings.hysteria2DefaultDownMbps,
          });
          const skippedById = new Map((built.skipped ?? []).map((item) => [item.nodeId, item.error]));
          chunk.forEach((node, offset) => {
            const skipError = skippedById.get(node.id);
            if (skipError !== undefined) {
              emit(index + offset, failed(kind, node.id, skipError));
            } else {
              runnable.push({ node, offset });
            }
          });
          if (!runnable.length) continue;
          ports = await allocateProbePorts(runnable.length);
          signal.throwIfAborted();
          const inbounds = built.config.inbounds as Array<Record<string, unknown>>;
          inbounds.forEach((inbound, idx) => { inbound.listen_port = ports[idx]; });
          core = await this.launch(JSON.stringify(built.config), ports, signal);
          await waitForCore(core, async (readySignal) => {
            const ready = await Promise.all(ports.map((port) => portReady(port, readySignal)));
            return ready.every(Boolean);
          }, signal);
        } catch (error) {
          await core?.stop();
          if (!signal.aborted) {
            const targets = runnable.length ? runnable : chunk.map((node, offset) => ({ node, offset }));
            targets.forEach(({ node, offset }) => emit(index + offset, failed(kind, node.id, error)));
          }
          continue;
        }
        try {
          await this.pool(runnable.map(({ node }) => node), concurrency, signal,
            (runIdx, result) => emit(index + runnable[runIdx].offset, result), kind,
            (node, runIdx) => throughProxy(kind, node.id, ports[runIdx], url, timeoutMs, signal));
        } finally {
          await core.stop();
        }
      }
    });
  }

  private run(
    nodes: ProxyNode[], kind: NodeTestKind, progress: Progress | undefined,
    work: (signal: AbortSignal, emit: (index: number, result: NodeTestResult) => void) => Promise<void>,
  ): Promise<NodeTestResult[]> {
    const controller = new AbortController();
    const results: NodeTestResult[] = [];
    let completed = 0;
    const batch = Promise.resolve().then(async () => {
      await work(controller.signal, (index, result) => {
        results[index] = result;
        progress?.({ kind, completed: ++completed, total: nodes.length, result });
      });
      return results.filter(Boolean);
    }).finally(() => { this.active.delete(controller); });
    this.active.set(controller, batch);
    return batch;
  }

  private async pool(
    nodes: ProxyNode[], concurrency: number, signal: AbortSignal,
    emit: (index: number, result: NodeTestResult) => void, kind: NodeTestKind,
    test: (node: ProxyNode, index: number) => Promise<NodeTestResult>,
  ): Promise<void> {
    const limit = Math.min(nodes.length, 64, Math.max(1, Math.floor(concurrency) || 1));
    let next = 0;
    await Promise.all(Array.from({ length: limit }, async () => {
      while (!signal.aborted && next < nodes.length) {
        const index = next++;
        const node = nodes[index];
        const result = await test(node, index).catch((error: unknown) => failed(kind, node.id, error));
        if (!signal.aborted) emit(index, result);
      }
    }));
  }
}

export function createProbeRunner(
  executable: string, runtime: string, schema: () => Promise<SingBoxConfigOptions['schema']>,
): ProbeRunner {
  return new ProbeRunner((config) => launchCore(executable, runtime, config, () => {}), schema);
}
