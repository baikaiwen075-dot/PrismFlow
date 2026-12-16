import os from 'node:os';
import type { AppSettings } from '@prismflow/core';

export interface ActiveCore {
  nodeId: string;
  config: string;
  settings: AppSettings;
}

interface ResumeMonitor {
  on(event: 'resume', listener: () => void): void;
  removeListener(event: 'resume', listener: () => void): void;
}

interface RecoveryOptions {
  signal: AbortSignal;
  queue(work: () => Promise<void>): Promise<void>;
  current(): ActiveCore | undefined;
  restart(session: ActiveCore): Promise<void>;
  report(error: Error): void;
}

export function watchPowerResume(monitor: ResumeMonitor, options: RecoveryOptions) {
  const { signal, queue, current, restart, report } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued: ActiveCore | undefined;

  function cancel(): void {
    clearTimeout(timer);
    timer = undefined;
    queued = undefined;
  }

  async function refresh(session: ActiveCore): Promise<void> {
    timer = undefined;
    queued = session;
    try {
      await queue(async () => {
        // A stop, crash or manual reconnect can win the queue during the delay.
        if (!signal.aborted && queued === session && current() === session) await restart(session);
      });
    } catch (error) {
      if (!signal.aborted) {
        const reason = error instanceof Error ? error.message : String(error);
        report(new Error(`sing-box restart after Windows resume failed: ${reason}`));
      }
    } finally {
      if (queued === session) queued = undefined;
    }
  }

  function resume(): void {
    const session = current();
    if (!session || queued || signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(session), 1500);
  }

  if (!signal.aborted) {
    monitor.on('resume', resume);
    signal.addEventListener('abort', () => {
      cancel();
      monitor.removeListener('resume', resume);
    }, { once: true });
  }
  return { cancel };
}

const tunnelAdapter = /^(tun|wintun|sing-box|utun|tap|ppp)/i;
const virtualAdapter = /\b(vmware|vmnet\d*|virtualbox|vboxnet\d*|vethernet|wsl|hyper-v|docker|npcap)\b/i;
const localOrTunnelAddress = /^(169\.254\.|fe80:|172\.19\.0\.|fdfe:dcba:9876:)/i;

export function snapshotPhysicalNetwork(interfaces = os.networkInterfaces()) {
  const physical: string[] = [];
  const virtual: string[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (tunnelAdapter.test(name)) continue;
    const target = virtualAdapter.test(name) ? virtual : physical;
    for (const entry of entries ?? []) {
      const address = entry.address?.trim();
      if (entry.internal || !address || localOrTunnelAddress.test(address)) continue;
      target.push(`${name}|${entry.family}|${address}`);
    }
  }
  const primary = physical.sort().join('\n');
  const fallback = virtual.sort().join('\n');
  const fingerprint = primary || fallback;
  return { primary, fallback, online: fingerprint.length > 0, fingerprint };
}

interface NetworkRecoveryOptions extends RecoveryOptions {
  interfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  probe?: (session: ActiveCore, signal: AbortSignal) => Promise<boolean>;
  pollIntervalMs?: number;
  settleDelayMs?: number;
  probeIdleMs?: number;
  probeRetryMs?: number;
  probeCooldownMs?: number;
}

export function watchNetworkRecovery(options: NetworkRecoveryOptions) {
  const {
    signal, queue, current, restart, report, interfaces = os.networkInterfaces, probe,
    pollIntervalMs = 2000, settleDelayMs = 1500, probeIdleMs = 30_000,
    probeRetryMs = 6000, probeCooldownMs = 120_000,
  } = options;
  let trackedSession: ActiveCore | undefined;
  let usesPrimary = false;
  let baseline: string | undefined;
  let wasOffline = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let queued: { source: 'network' | 'probe' } | undefined;
  let probing: AbortController | undefined;
  let failures = 0;
  let lastActivityAt = 0;
  let lastProbeAt = 0;
  // A successful restart creates a new ActiveCore for the same node.
  let lastProbeRestart: { nodeId: string; at: number } | undefined;

  function abortProbe(): void {
    probing?.abort();
    probing = undefined;
  }

  function noteActivity(): void {
    lastActivityAt = Date.now();
    failures = 0;
    abortProbe();
    if (queued?.source === 'probe') queued = undefined;
  }

  function clearPending(): void {
    clearTimeout(settleTimer);
    settleTimer = undefined;
    queued = undefined;
    abortProbe();
  }

  function track(session: ActiveCore | undefined): void {
    clearPending();
    trackedSession = session;
    usesPrimary = false;
    baseline = undefined;
    wasOffline = false;
    failures = 0;
    lastActivityAt = Date.now();
    lastProbeAt = 0;
    if (session && session.nodeId !== lastProbeRestart?.nodeId) lastProbeRestart = undefined;
  }

  function cancel(): void {
    track(undefined);
    lastProbeRestart = undefined;
  }

  function reportFailure(error: unknown): void {
    if (signal.aborted) return;
    const reason = error instanceof Error ? error.message : String(error);
    report(new Error(`sing-box network recovery failed: ${reason}`));
  }

  async function queueRestart(session: ActiveCore, source: 'network' | 'probe'): Promise<void> {
    if (signal.aborted || queued || current() !== session) return;
    const ticket = { source };
    queued = ticket;
    try {
      await queue(async () => {
        if (signal.aborted || queued !== ticket || current() !== session) return;
        // Connectivity can change between polls, even during a short settle delay.
        if (!stableNetwork(session)) return;
        if (source === 'probe') lastProbeRestart = { nodeId: session.nodeId, at: Date.now() };
        await restart(session);
      });
    } catch (error) {
      reportFailure(error);
    } finally {
      if (queued === ticket) queued = undefined;
    }
  }

  function stableNetwork(session: ActiveCore): boolean {
    const snap = snapshotPhysicalNetwork(interfaces());
    // Once a real NIC is seen, an always-on VM adapter must not mask a disconnect.
    usesPrimary ||= snap.primary.length > 0;
    const effective = usesPrimary ? snap.primary : snap.fallback;
    if (!effective) {
      wasOffline = true;
      clearPending();
      return false;
    }
    if (baseline === undefined) {
      baseline = effective;
      wasOffline = false;
    } else if (wasOffline || effective !== baseline) {
      baseline = effective;
      wasOffline = false;
      failures = 0;
      clearPending();
      settleTimer = setTimeout(() => {
        settleTimer = undefined;
        void queueRestart(session, 'network');
      }, settleDelayMs);
      return false;
    }
    return true;
  }

  async function checkTunnel(session: ActiveCore): Promise<void> {
    if (!probe || probing || settleTimer || queued || session.settings.routingMode === 'direct') return;
    const now = Date.now();
    if (failures ? now - lastProbeAt < probeRetryMs : now - lastActivityAt < probeIdleMs) return;
    lastProbeAt = now;
    const controller = new AbortController();
    probing = controller;
    let ok = false;
    try {
      ok = await probe(session, controller.signal);
    } catch {
      // A timeout or connection error counts as a failed probe unless cancelled.
    } finally {
      if (probing === controller) probing = undefined;
    }
    if (controller.signal.aborted || current() !== session || wasOffline) return;
    if (ok) {
      noteActivity();
      return;
    }
    if (++failures < 2) return;
    noteActivity();
    if (lastProbeRestart && Date.now() - lastProbeRestart.at < probeCooldownMs) return;
    await queueRestart(session, 'probe');
  }

  function poll(): void {
    const session = current();
    if (session !== trackedSession) track(session);
    if (!session) return;
    try {
      if (stableNetwork(session)) void checkTunnel(session);
    } catch (error) {
      clearPending();
      reportFailure(error);
    }
  }

  if (!signal.aborted) {
    const interval = setInterval(poll, pollIntervalMs);
    signal.addEventListener('abort', () => {
      clearInterval(interval);
      cancel();
    }, { once: true });
    poll();
  }
  return { cancel, noteActivity };
}
