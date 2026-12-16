import { EventEmitter } from 'node:events';
import type { NetworkInterfaceInfo } from 'node:os';
import { createDefaultSettings } from '@prismflow/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { snapshotPhysicalNetwork, watchNetworkRecovery, watchPowerResume, type ActiveCore } from '../main/services/powerRecovery';

function sessionMocks(shutdown = new AbortController()) {
  const session: ActiveCore = {
    nodeId: 'example', config: '{}', settings: { ...createDefaultSettings(), systemProxyMode: 'set' },
  };
  const current = vi.fn<() => ActiveCore | undefined>(() => session);
  const restart = vi.fn<(active: ActiveCore) => Promise<void>>().mockResolvedValue(undefined);
  const report = vi.fn();
  const queue = vi.fn((work: () => Promise<void>) => work());
  return { session, current, restart, report, queue, shutdown };
}

function setup(shutdown = new AbortController()) {
  const monitor = new EventEmitter();
  const { session, current, restart, report, queue } = sessionMocks(shutdown);
  const recovery = watchPowerResume(monitor, { signal: shutdown.signal, current, restart, report, queue });
  return { monitor, session, current, restart, report, queue, recovery, shutdown };
}

describe('Windows resume recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for the last wake event and restarts the same session once through the queue', async () => {
    const { monitor, session, restart, queue } = setup();
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1200);
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1499);
    expect(queue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledExactlyOnceWith(session);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores wakes while disconnected and never restarts a replacement, even for the same node', async () => {
    const { monitor, session, current, restart } = setup();
    current.mockReturnValueOnce(undefined);
    monitor.emit('resume');
    expect(vi.getTimerCount()).toBe(0);
    monitor.emit('resume');
    current.mockReturnValue({ ...session });
    await vi.advanceTimersByTimeAsync(1500);
    expect(restart).not.toHaveBeenCalled();
  });

  it('cancels the timer on manual stop and allows a later wake', async () => {
    const { monitor, recovery, restart } = setup();
    monitor.emit('resume');
    recovery.cancel();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(restart).not.toHaveBeenCalled();
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it.each(['stop', 'exit', 'shutdown'])('rechecks the session after waiting in the queue on %s', async (reason) => {
    const { monitor, recovery, shutdown, queue, current, restart } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    queue.mockImplementation((work) => gate.then(work));
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    expect(queue).toHaveBeenCalledTimes(1);
    if (reason === 'stop') recovery.cancel();
    if (reason === 'exit') current.mockReturnValue(undefined);
    if (reason === 'shutdown') shutdown.abort();
    release();
    await gate;
    expect(restart).not.toHaveBeenCalled();
  });

  it('removes only its own listener, clears the timer and ignores an already aborted signal', () => {
    const { monitor, shutdown } = setup();
    const other = vi.fn();
    monitor.on('resume', other);
    monitor.emit('resume');
    shutdown.abort();
    expect(vi.getTimerCount()).toBe(0);
    expect(monitor.listeners('resume')).toEqual([other]);
    expect(setup(shutdown).monitor.listenerCount('resume')).toBe(0);
  });

  it('coalesces events during a restart and reports failures without an unbounded retry', async () => {
    const { monitor, restart, report } = setup();
    let reject!: (error: Error) => void;
    restart.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    monitor.emit('resume');
    reject(new Error('bind failed'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: expect.stringMatching(/resume failed.*bind failed/i),
    }));
    expect(restart).toHaveBeenCalledTimes(1);
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    expect(restart).toHaveBeenCalledTimes(2);
  });

  it('handles queue rejection without an unhandled promise rejection', async () => {
    const { monitor, restart, queue, report } = setup();
    queue.mockRejectedValueOnce(new Error('queue closed'));
    monitor.emit('resume');
    await vi.advanceTimersByTimeAsync(1500);
    expect(restart).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('queue closed') }));
  });
});

function nic(address: string, internal = false): NetworkInterfaceInfo {
  const base = { address, internal, mac: '', cidr: null, netmask: '' };
  return address.includes(':') ? { ...base, family: 'IPv6', scopeid: 0 } : { ...base, family: 'IPv4' };
}

const wifi = { WLAN: [nic('192.0.2.10')] };
const vmnet = { 'VMware Network Adapter VMnet8': [nic('198.51.100.8')] };
const laptop = { ...wifi, ...vmnet };

describe('physical network snapshot', () => {
  it('ignores internal, link-local, missing and tunnel addresses, even on renamed adapters', () => {
    const snap = snapshotPhysicalNetwork({
      Loopback: [nic('127.0.0.1', true), nic('::1', true)],
      Inactive: undefined,
      Ethernet: [nic(''), nic('169.254.0.1'), nic('Fe80::1'), nic('172.19.0.2'), nic('FDFE:DCBA:9876::2')],
      tun0: [nic('172.19.0.1')],
      ...Object.fromEntries(['TUN2', 'Wintun', 'sing-box', 'utun1', 'TAP-Windows', 'ppp0']
        .map((name) => [name, [nic('192.0.2.1')]])),
    });
    expect(snap).toEqual({ primary: '', fallback: '', fingerprint: '', online: false });
  });

  it('sorts physical and virtual entries independently and prefers physical addresses', () => {
    const first = snapshotPhysicalNetwork({
      WLAN: [nic('2001:db8::1'), ...wifi.WLAN],
      ...vmnet, VMnet1: [nic('198.51.100.1')], Ethernet: [nic('192.0.2.11')],
    });
    const primary = 'Ethernet|IPv4|192.0.2.11\nWLAN|IPv4|192.0.2.10\nWLAN|IPv6|2001:db8::1';
    expect(first).toEqual({
      primary, fingerprint: primary, online: true,
      fallback: 'VMnet1|IPv4|198.51.100.1\nVMware Network Adapter VMnet8|IPv4|198.51.100.8',
    });
    expect(snapshotPhysicalNetwork({
      Ethernet: [nic('192.0.2.11')], VMnet1: [nic('198.51.100.1')], ...vmnet,
      WLAN: [...wifi.WLAN, nic('2001:db8::1')],
    })).toEqual(first);
  });

  it('uses virtual adapters as the fingerprint when they are the only interfaces', () => {
    const names = ['VirtualBox', 'vboxnet0', 'vEthernet (Default Switch)', 'WSL', 'Hyper-V', 'Docker', 'Npcap'];
    const snap = snapshotPhysicalNetwork(Object.fromEntries(names.map((name) => [name, [nic('192.0.2.4')]])));
    const fallback = names.map((name) => `${name}|IPv4|192.0.2.4`).sort().join('\n');
    expect(snap).toEqual({ primary: '', fallback, fingerprint: fallback, online: true });
  });
});

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

function setupNetwork(initial: Interfaces = laptop, shutdown = new AbortController()) {
  const context = sessionMocks(shutdown);
  const interfaces = vi.fn<() => Interfaces>(() => initial);
  const probe = vi.fn<(session: ActiveCore, signal: AbortSignal) => Promise<boolean>>().mockResolvedValue(true);
  const recovery = watchNetworkRecovery({
    ...context, signal: shutdown.signal, interfaces, probe,
    pollIntervalMs: 100, settleDelayMs: 250, probeIdleMs: 500, probeRetryMs: 200, probeCooldownMs: 2000,
  });
  return { ...context, recovery, interfaces, probe };
}

describe('Windows network recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => { vi.useRealTimers(); });

  it('detects a same-IP WLAN reconnect while VMnet8 stays up and waits for the last transition', async () => {
    const { interfaces, probe, restart, session, queue } = setupNetwork();
    interfaces.mockReturnValue(vmnet);
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    interfaces.mockReturnValue(laptop);
    await vi.advanceTimersByTimeAsync(100);
    interfaces.mockReturnValue(vmnet);
    await vi.advanceTimersByTimeAsync(300);
    expect(queue).not.toHaveBeenCalled();
    interfaces.mockReturnValue(laptop);
    await vi.advanceTimersByTimeAsync(349);
    expect(probe).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledExactlyOnceWith(session);
  });

  it('ignores virtual adapter churn and coalesces IP changes and a switch to Ethernet', async () => {
    const { interfaces, queue, restart, session, recovery } = setupNetwork();
    interfaces.mockReturnValue(wifi);
    await vi.advanceTimersByTimeAsync(400);
    expect(queue).not.toHaveBeenCalled();
    interfaces.mockReturnValue({ WLAN: [nic('192.0.2.11')] });
    await vi.advanceTimersByTimeAsync(200);
    interfaces.mockReturnValue({ Ethernet: [nic('192.0.2.11')] });
    await vi.advanceTimersByTimeAsync(349);
    recovery.noteActivity();
    expect(queue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(restart).toHaveBeenCalledExactlyOnceWith(session);
  });

  it('supports virtual-only machines and treats their first online snapshot as a baseline', async () => {
    const { interfaces, restart } = setupNetwork({});
    const vm = { vEthernet: [nic('203.0.113.1')] };
    interfaces.mockReturnValue(vm);
    await vi.advanceTimersByTimeAsync(400);
    expect(restart).not.toHaveBeenCalled();
    interfaces.mockReturnValue({});
    await vi.advanceTimersByTimeAsync(100);
    interfaces.mockReturnValue(vm);
    await vi.advanceTimersByTimeAsync(350);
    expect(restart).toHaveBeenCalledTimes(1);
    interfaces.mockReturnValue({ vEthernet: [nic('203.0.113.2')] });
    await vi.advanceTimersByTimeAsync(300);
    expect(restart).toHaveBeenCalledTimes(2);
  });

  it('rechecks connectivity between polls before restarting and works without a health probe', async () => {
    const context = sessionMocks();
    const interfaces = vi.fn<() => Interfaces>(() => wifi);
    watchNetworkRecovery({ ...context, interfaces, signal: context.shutdown.signal });
    interfaces.mockReturnValue({ WLAN: [nic('192.0.2.11')] });
    await vi.advanceTimersByTimeAsync(3499);
    expect(context.queue).not.toHaveBeenCalled();
    interfaces.mockReturnValue({});
    await vi.advanceTimersByTimeAsync(1);
    expect(context.restart).not.toHaveBeenCalled();
    interfaces.mockReturnValue(wifi);
    await vi.advanceTimersByTimeAsync(2000);
    expect(context.restart).toHaveBeenCalledExactlyOnceWith(context.session);
  });

  it.each(['cancel', 'shutdown', 'replace', 'offline', 'stop'])('invalidates queued work on %s', async (event) => {
    const { interfaces, queue, current, session, shutdown, recovery, restart, probe } = setupNetwork();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    queue.mockImplementation((work) => gate.then(work));
    interfaces.mockReturnValue({ WLAN: [nic('192.0.2.11')] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
    if (event === 'cancel') recovery.cancel();
    if (event === 'shutdown') shutdown.abort();
    if (event === 'replace') current.mockReturnValue({ ...session });
    if (event === 'offline') interfaces.mockReturnValue(vmnet);
    if (event === 'stop') current.mockReturnValue(undefined);
    release();
    await gate;
    expect(restart).not.toHaveBeenCalled();
  });

  it('resets interface selection after stop and resumes polling for a new session after cancel', async () => {
    const { interfaces, current, session, recovery, restart, shutdown } = setupNetwork();
    interfaces.mockReturnValue({ WLAN: [nic('192.0.2.11')] });
    await vi.advanceTimersByTimeAsync(100);
    recovery.cancel();
    current.mockReturnValue(undefined);
    await vi.advanceTimersByTimeAsync(500);
    expect(restart).not.toHaveBeenCalled();
    const next = { ...session };
    current.mockReturnValue(next);
    interfaces.mockReturnValue(vmnet);
    await vi.advanceTimersByTimeAsync(100);
    interfaces.mockReturnValue({ VMnet1: [nic('198.51.100.1')] });
    await vi.advanceTimersByTimeAsync(350);
    expect(restart).toHaveBeenCalledExactlyOnceWith(next);
    shutdown.abort();
    expect(vi.getTimerCount()).toBe(0);
    setupNetwork(wifi, shutdown);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips busy streams and direct mode, and delays probing again after a successful check', async () => {
    const { recovery, session, probe } = setupNetwork();
    await vi.advanceTimersByTimeAsync(400);
    recovery.noteActivity();
    await vi.advanceTimersByTimeAsync(499);
    expect(probe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(probe).toHaveBeenCalledExactlyOnceWith(session, expect.any(AbortSignal));
    session.settings.routingMode = 'direct';
    await vi.advanceTimersByTimeAsync(3000);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('requires two consecutive failures, resetting the streak on traffic or a successful check', async () => {
    const { probe, recovery, restart } = setupNetwork();
    probe.mockResolvedValue(false).mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(600);
    recovery.noteActivity();
    await vi.advanceTimersByTimeAsync(699);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(700);
    expect(probe).toHaveBeenCalledTimes(4);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('retries thrown errors and honors cooldown across a restart that replaces the ActiveCore', async () => {
    const { probe, restart, current, session } = setupNetwork();
    probe.mockRejectedValue(new Error('timeout'));
    restart.mockImplementationOnce(async () => { current.mockReturnValue({ ...session }); });
    await vi.advanceTimersByTimeAsync(499);
    expect(probe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(restart).toHaveBeenCalledExactlyOnceWith(session);
    await vi.advanceTimersByTimeAsync(2199);
    expect(restart).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(restart).toHaveBeenCalledTimes(2);
  });

  it.each(['cancel', 'shutdown', 'replace', 'offline', 'stop', 'activity'])('aborts an in-flight retry on %s', async (event) => {
    const { current, session, probe, interfaces, recovery, shutdown, restart } = setupNetwork();
    let finish!: (ok: boolean) => void;
    probe.mockResolvedValueOnce(false).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(1200);
    expect(probe).toHaveBeenCalledTimes(2);
    const signal = probe.mock.calls[1][1];
    expect(signal.aborted).toBe(false);
    if (event === 'cancel') recovery.cancel();
    if (event === 'shutdown') shutdown.abort();
    if (event === 'replace') current.mockReturnValue({ ...session });
    if (event === 'offline') interfaces.mockReturnValue(vmnet);
    if (event === 'stop') current.mockReturnValue(undefined);
    if (event === 'activity') recovery.noteActivity();
    await vi.advanceTimersByTimeAsync(100);
    expect(signal.aborted).toBe(true);
    finish(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(restart).not.toHaveBeenCalled();
    if (event === 'shutdown') expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a queued probe restart if downloads resume before it runs', async () => {
    const { queue, probe, recovery, restart } = setupNetwork();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    queue.mockImplementationOnce((work) => gate.then(work));
    probe.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(700);
    expect(queue).toHaveBeenCalledTimes(1);
    recovery.noteActivity();
    release();
    await gate;
    expect(restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(700);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it.each(['queue', 'restart'])('reports %s failures without unhandled rejections', async (source) => {
    const { restart, queue, report, probe } = setupNetwork();
    probe.mockResolvedValue(false);
    if (source === 'queue') queue.mockImplementationOnce(() => { throw new Error('unavailable'); });
    else restart.mockRejectedValueOnce('unavailable');
    await vi.advanceTimersByTimeAsync(700);
    expect(report).toHaveBeenCalledExactlyOnceWith(new Error('sing-box network recovery failed: unavailable'));
  });
});
