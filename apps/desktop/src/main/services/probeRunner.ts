import { randomUUID } from 'node:crypto';
import { createConnection, createServer, type Server } from 'node:net';
import { performance } from 'node:perf_hooks';
import { finished } from 'node:stream/promises';
import {
  buildProbePoolConfig, isUdpOnlyProtocol,
  type AppSettings, type NodeTestKind, type NodeTestResult, type ProbePoolConfigResult, type ProxyNode,
  type SingBoxConfigOptions, type TestBatchProgress,
} from '@prismflow/core';
import { ClashApiClient } from './clashApi';
import { launchCore, portReady, waitForCore, type ClashEndpoint, type RunningCore } from './coreProcess';
import { createProxyClient } from './proxyHttp';

type Progress = (event: TestBatchProgress) => void;
type Launch = (configJson: string, ports: number[], signal: AbortSignal) => Promise<RunningCore>;
const maxPoolNodes = 256;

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
    private readonly selectProxy?: (
      endpoint: ClashEndpoint, selectorTag: string, nodeTag: string, signal: AbortSignal,
    ) => Promise<void>,
    private readonly clashReady?: (endpoint: ClashEndpoint, signal: AbortSignal) => Promise<boolean>,
    private readonly defaultInterface?: () => Promise<string | undefined>,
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
      const maxWorkers = Math.min(32, Math.max(1, Math.floor(concurrency) || 1));
      for (let index = 0; index < nodes.length && !signal.aborted; index += maxPoolNodes) {
        const chunk = nodes.slice(index, index + maxPoolNodes);
        let defaultInterface: string | undefined;
        try {
          defaultInterface = (await this.defaultInterface?.())?.trim() || undefined;
        } catch {
          // A failed lookup still leaves the main TUN's process-path bypass in place.
        }
        // Compile once using placeholders. Skipped peers must not consume worker ports.
        const built = buildProbePoolConfig({
          nodes: chunk, schema, clashApiPort: maxWorkers + 1, clashApiSecret: randomUUID(),
          defaultInterface, dnsDirect: settings.dnsDirect, ipv6Enabled: settings.ipv6Enabled,
          workerPorts: Array.from({ length: maxWorkers }, (_, w) => w + 1),
          hysteria2DefaultUpMbps: settings.hysteria2DefaultUpMbps,
          hysteria2DefaultDownMbps: settings.hysteria2DefaultDownMbps,
        });
        const runnable: ProxyNode[] = [];
        const offsets: number[] = [];
        // Tags carry the original position. Even repeated IDs in a test request
        // must not shift the selected outbound after a skipped peer.
        let skippedIndex = 0;
        for (const [offset, node] of chunk.entries()) {
          if (signal.aborted) return;
          if (built.nodeTags[runnable.length]?.tag === `probe-node-${offset + 1}`) {
            runnable.push(node);
            offsets.push(offset);
          } else {
            const error = built.skipped?.[skippedIndex++]?.error ?? 'Invalid probe node';
            emit(index + offset, failed(kind, node.id, error));
          }
        }
        if (!runnable.length || signal.aborted) continue;
        let pool;
        try {
          pool = await this.startPool(built, signal);
        } catch (error) {
          if (!signal.aborted) {
            runnable.forEach((node, i) => emit(index + offsets[i], failed(kind, node.id, error)));
          }
          continue;
        }
        const { core, workerPorts, select } = pool;
        try {
          await this.pool(runnable, workerPorts.length, signal,
            (i, result) => emit(index + offsets[i], result), kind,
            async (node, i, w) => {
              await select(built.selectorTags[w], built.nodeTags[i].tag);
              signal.throwIfAborted();
              return throughProxy(kind, node.id, workerPorts[w], url, timeoutMs, signal);
            });
        } finally {
          await core.stop();
        }
      }
    });
  }

  private async startPool(built: ProbePoolConfigResult, signal: AbortSignal) {
    const workerCount = built.workerPorts.length;
    const ports = await allocateProbePorts(workerCount + 1);
    signal.throwIfAborted();
    const workerPorts = ports.slice(0, workerCount);
    const endpoint = { port: ports[workerCount], secret: built.clashApiSecret };
    const clash = new ClashApiClient(endpoint);
    const inbounds = built.config.inbounds as Array<{ listen_port: number }>;
    inbounds.forEach((inbound, w) => { inbound.listen_port = workerPorts[w]; });
    const experimental = built.config.experimental as { clash_api: { external_controller: string } };
    experimental.clash_api.external_controller = `127.0.0.1:${endpoint.port}`;

    const core = await this.launch(JSON.stringify(built.config), ports, signal);
    try {
      await waitForCore(core, async (readySignal) => {
        const ready = this.clashReady
          ? await this.clashReady(endpoint, readySignal)
          : !!this.selectProxy || await clash.ready(readySignal);
        if (!ready) return false;
        return (await Promise.all(workerPorts.map((port) => portReady(port, readySignal)))).every(Boolean);
      }, signal);
      signal.throwIfAborted();
      const select = (selector: string, tag: string) => this.selectProxy
        ? this.selectProxy(endpoint, selector, tag, signal)
        : clash.selectProxy(selector, tag, signal);
      return { core, workerPorts, select };
    } catch (error) {
      await core.stop();
      throw error;
    }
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
    test: (node: ProxyNode, index: number, worker: number) => Promise<NodeTestResult>,
  ): Promise<void> {
    const limit = Math.min(nodes.length, 64, Math.max(1, Math.floor(concurrency) || 1));
    let next = 0;
    await Promise.all(Array.from({ length: limit }, async (_, worker) => {
      while (!signal.aborted && next < nodes.length) {
        const index = next++;
        const node = nodes[index];
        const result = await test(node, index, worker).catch((error: unknown) => failed(kind, node.id, error));
        if (!signal.aborted) emit(index, result);
      }
    }));
  }
}

export function createProbeRunner(
  executable: string, runtime: string, schema: () => Promise<SingBoxConfigOptions['schema']>,
  defaultInterface?: () => Promise<string | undefined>,
): ProbeRunner {
  return new ProbeRunner((config) => launchCore(executable, runtime, config, () => {}), schema,
    undefined, undefined, defaultInterface);
}
