import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { proxyOutboundTag, type AppSettings, type CoreStatus, type LogEntry, type SingBoxConfigOptions } from '@prismflow/core';
import type { ActiveCore } from './powerRecovery';
import { isMissing } from './stateStore';

export interface ClashEndpoint { port: number; secret?: string }
export type LogListener = (entry: LogEntry) => void;
const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'panic'] as const;

export function parseCoreLog(line: string, fallback: LogEntry['level']): LogEntry {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  const match = /^(?:(?:([+-]\d{4})\s+)?(?:(\d{4}-\d{2}-\d{2})[ T])?(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+)?(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|PANIC)\b[:\s]*(.*)$/i.exec(clean);
  const level = match?.[4].toLowerCase().replace('warning', 'warn');
  const timestamp = match?.[2] ? Date.parse(`${match[2]}T${match[3]}${match[1] ?? ''}`) : NaN;
  return {
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    level: levels.find((item) => item === level) ?? fallback,
    message: match?.[5] ?? clean,
  };
}

export function extractClashEndpoint(configJson: string): ClashEndpoint | undefined {
  const config = JSON.parse(configJson) as {
    experimental?: { clash_api?: { external_controller?: string; secret?: string } };
  };
  const api = config?.experimental?.clash_api;
  if (!api?.external_controller) return undefined;
  const match = /^127\.0\.0\.1:(\d+)$/.exec(api.external_controller);
  const port = Number(match?.[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Clash API must listen on a valid IPv4 loopback port');
  }
  if (api.secret !== undefined && typeof api.secret !== 'string') throw new Error('Invalid Clash API secret');
  return { port, secret: api.secret };
}

// Reconcile the original configuration only on cold recovery, off the hot-switch path.
export function configForRestart({ config, nodeId, settings }: ActiveCore): string {
  const parsed = JSON.parse(config) as {
    outbounds?: Array<{ type?: string; tag?: string; outbounds?: string[]; default?: string }>;
    experimental?: { clash_api?: { default_mode?: string } };
  };
  const selector = parsed.outbounds?.find(({ type, tag }) => type === 'selector' && tag === 'proxy');
  const selected = proxyOutboundTag(nodeId);
  if (selector?.outbounds?.includes(selected)) selector.default = selected;
  const api = parsed.experimental?.clash_api;
  const mode = settings.routingMode;
  if (api?.default_mode) api.default_mode = mode[0].toUpperCase() + mode.slice(1);
  return JSON.stringify(parsed);
}

export function withRuntimeCache(configJson: string, runtime: string): string {
  const config = JSON.parse(configJson) as { experimental?: { cache_file?: { enabled?: boolean; path?: string } } } | null;
  const cache = config?.experimental?.cache_file;
  if (cache?.enabled !== true || (cache.path !== undefined && cache.path !== '')) return configJson;
  cache.path = join(runtime, 'cache.db');
  return JSON.stringify(config);
}

export function withTunProcessBypass(configJson: string, processPaths: readonly string[]): string {
  const missing = new Map<string, string>();
  for (const path of processPaths) {
    const trimmed = path.trim();
    const key = trimmed.toLowerCase();
    if (trimmed && !missing.has(key)) missing.set(key, trimmed);
  }
  if (!missing.size) return configJson;

  const config = JSON.parse(configJson) as {
    inbounds?: Array<{ type?: unknown }>;
    route?: { rules?: Array<Record<string, unknown>> };
  } | null;
  const rules = config?.route?.rules;
  if (!Array.isArray(config?.inbounds) || !config.inbounds.some((inbound) => inbound?.type === 'tun') ||
      !Array.isArray(rules)) return configJson;

  // Only unconditional process-path routes ahead of all other actions guarantee bypass.
  for (const rule of rules) {
    if (rule?.action !== 'route' || rule.outbound !== 'direct' || !('process_path' in rule)) break;
    if (Object.keys(rule).some((key) => !['process_path', 'action', 'outbound'].includes(key))) continue;
    const paths = Array.isArray(rule.process_path) ? rule.process_path : [rule.process_path];
    for (const path of paths) {
      if (typeof path === 'string') missing.delete(path.toLowerCase());
    }
    if (!missing.size) return configJson;
  }
  rules.unshift({ process_path: [...missing.values()], action: 'route', outbound: 'direct' });
  return JSON.stringify(config);
}

export function probeSchema(version: string | null): NonNullable<SingBoxConfigOptions['schema']> {
  const [major, minor] = (version ?? '').split('.').map(Number);
  return major > 1 || (major === 1 && minor >= 13) ? 'modern' : '1.11';
}

export interface RunningCore {
  closed: Promise<{ error?: string }>;
  stop(): Promise<void>;
}

export async function checkCoreConfig(
  executable: string, runtime: string, configJson: string, signal?: AbortSignal,
): Promise<void> {
  await mkdir(runtime, { recursive: true });
  const work = await mkdtemp(join(runtime, 'check-'));
  const config = join(work, 'config.json');
  try {
    await writeFile(config, withRuntimeCache(configJson, runtime), { flag: 'wx', mode: 0o600 });
    const checkSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
    await promisify(execFile)(executable, ['check', '-c', config], {
      cwd: work, windowsHide: true, signal: checkSignal,
    });
  } catch (error) {
    if (isMissing(error)) throw new Error('CORE_MISSING');
    const detail = typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string'
      ? error.stderr.trim() : '';
    throw new Error(detail || (error instanceof Error ? error.message : 'sing-box config check failed'));
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }).catch(() => {});
  }
}

export async function launchCore(
  executable: string, runtime: string, configJson: string, onLog: LogListener,
): Promise<RunningCore> {
  await mkdir(runtime, { recursive: true });
  const work = await mkdtemp(join(runtime, 'core-'));
  const config = join(work, 'config.json');
  let cleaning: Promise<void> | undefined;
  const cleanup = () => cleaning ??= rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  try {
    await writeFile(config, configJson, { flag: 'wx', mode: 0o600 });
    const child = spawn(executable, ['run', '-c', config], { cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let spawnError: string | undefined;
    let lastErrorMessage: string | undefined;
    let exited = false;
    for (const [stream, fallback] of [[child.stdout, 'info'], [child.stderr, 'error']] as const) {
      createInterface({ input: stream }).on('line', (line) => {
        const entry = parseCoreLog(line, fallback);
        if (entry.message && (entry.level === 'error' || entry.level === 'fatal' || entry.level === 'panic')) {
          lastErrorMessage = entry.message;
        }
        onLog(entry);
      });
    }
    child.on('error', (error) => {
      spawnError = isMissing(error) ? 'CORE_MISSING' : error.message;
    });
    const closed = new Promise<{ error?: string }>((resolve) => {
      child.once('close', (code, signal) => {
        exited = true;
        const baseError = spawnError ?? (code === 0 ? undefined : `sing-box exited (${code ?? signal})`);
        const error = baseError && lastErrorMessage && baseError !== 'CORE_MISSING'
          ? `${baseError}: ${lastErrorMessage}`
          : baseError;
        void cleanup().then(
          () => resolve({ error }), (failure: Error) => resolve({ error: error ?? failure.message }),
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (error) => reject(isMissing(error) ? new Error('CORE_MISSING') : error));
    });
    let stopping: Promise<void> | undefined;
    return {
      closed,
      stop: () => stopping ??= (async () => {
        if (!exited) child.kill('SIGTERM');
        const timer = new AbortController();
        try {
          await Promise.race([
            closed,
            sleep(1500, undefined, { signal: timer.signal }).then(() => {
              if (!exited) child.kill('SIGKILL');
            }),
          ]);
        } finally {
          timer.abort();
        }
        await closed;
      })(),
    };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

export async function waitForCore(
  process: RunningCore, check: (signal: AbortSignal) => Promise<boolean>, signal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController();
  const signals = [controller.signal, AbortSignal.timeout(10_000), ...(signal ? [signal] : [])];
  const combined = AbortSignal.any(signals);
  try {
    await Promise.race([
      process.closed.then(({ error }) => { throw new Error(error ?? 'sing-box exited during startup'); }),
      (async () => {
        while (!combined.aborted) {
          if (await check(combined).catch(() => false) && !combined.aborted) return;
          await sleep(50, undefined, { signal: combined });
        }
        combined.throwIfAborted();
      })(),
    ]);
  } finally {
    controller.abort();
  }
}

async function versionOutput(executable: string, runtime: string): Promise<string> {
  const { stdout } = await promisify(execFile)(executable, ['version'], { cwd: runtime, windowsHide: true, timeout: 5000 });
  return stdout;
}

interface CoreIO {
  launchCore: typeof launchCore;
  portReady: typeof portReady;
  versionOutput?: typeof versionOutput;
}

export class CoreProcessManager {
  private process?: RunningCore;
  private status: CoreStatus = { running: false };
  private version?: string;
  private endpoint?: ClashEndpoint;

  constructor(
    private readonly executable: string, private readonly runtime: string, private readonly onLog: LogListener,
    private readonly onExit: (status: CoreStatus) => void,
    private readonly io: CoreIO = { launchCore, portReady },
  ) {}

  get clashEndpoint(): ClashEndpoint | undefined { return this.endpoint; }

  getCoreStatus(): CoreStatus {
    return { ...this.status, coreVersion: this.version };
  }

  setActiveNodeId(nodeId: string): void {
    if (this.status.running) this.status.nodeId = nodeId;
  }

  async getCoreVersion(): Promise<string | null> {
    return this.version ?? this.refreshCoreVersion();
  }

  async refreshCoreVersion(): Promise<string | null> {
    try {
      const stdout = await (this.io.versionOutput ?? versionOutput)(this.executable, this.runtime);
      this.version = /\bsing-box version\s+v?(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)/i.exec(stdout)?.[1];
      return this.version ?? null;
    } catch (error) {
      this.version = undefined;
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async checkConfig(configJson: string, signal?: AbortSignal): Promise<void> {
    await checkCoreConfig(this.executable, this.runtime, configJson, signal);
  }

  async startProxy(nodeId: string, configJson: string, settings: AppSettings, signal?: AbortSignal): Promise<void> {
    if (this.process) throw new Error('sing-box is already running');
    signal?.throwIfAborted();
    const { launchCore, portReady } = this.io;
    const endpoint = extractClashEndpoint(configJson);
    const checkSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(400)]) : AbortSignal.timeout(400);
    if (await portReady(settings.mixedPort, checkSignal)) {
      throw new Error(`PORT_IN_USE:${settings.mixedPort}`);
    }
    if (endpoint && await portReady(endpoint.port, checkSignal)) {
      throw new Error(`PORT_IN_USE:${endpoint.port}`);
    }
    signal?.throwIfAborted();
    const process = await launchCore(this.executable, this.runtime, withRuntimeCache(configJson, this.runtime), this.onLog);
    this.process = process;
    void process.closed.then(({ error }) => {
      if (this.process !== process) return;
      const wasRunning = this.status.running;
      this.process = undefined;
      this.endpoint = undefined;
      this.status = { running: false, error: error ?? (wasRunning ? 'sing-box stopped unexpectedly' : 'sing-box exited during startup') };
      // Failed starts already reject to the caller, which owns rollback.
      if (wasRunning) this.onExit(this.getCoreStatus());
    });
    try {
      await waitForCore(process, async (signal) => {
        if (!endpoint) return portReady(settings.mixedPort, signal);
        const response = await fetch(`http://127.0.0.1:${endpoint.port}/version`, {
          headers: endpoint.secret ? { Authorization: `Bearer ${endpoint.secret}` } : {},
          redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
        });
        await response.body?.cancel();
        return response.ok && await portReady(settings.mixedPort, signal);
      }, signal);
      signal?.throwIfAborted();
      if (this.process !== process) throw new Error('sing-box exited during startup');
      this.endpoint = endpoint;
      this.status = { running: true, nodeId, startedAt: Date.now() };
    } catch (error) {
      if (this.process === process) {
        this.process = undefined;
        this.status = { running: false, error: (error as Error).message };
        await process.stop();
      }
      throw error;
    }
  }

  async stopProxy(): Promise<void> {
    const process = this.process;
    this.process = undefined;
    this.endpoint = undefined;
    this.status = { running: false };
    await process?.stop();
  }

  async restartProxy(nodeId: string, configJson: string, settings: AppSettings, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.stopProxy();
    await this.startProxy(nodeId, configJson, settings, signal);
  }
}

export function portReady(port: number, signal: AbortSignal): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port, signal, timeout: 250 });
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready); };
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}
