import { createServer } from 'node:net';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createDefaultSettings, proxyOutboundTag } from '@prismflow/core';
import { describe, expect, it, vi } from 'vitest';
import {
  CoreProcessManager, configForRestart, extractClashEndpoint, launchCore, parseCoreLog, probeSchema,
  withRuntimeCache, withTunProcessBypass,
} from '../main/services/coreProcess';
import { temporaryDirectory } from './fixtures';

function fakeChild() {
  let exit!: (outcome: { error?: string }) => void;
  const closed = new Promise<{ error?: string }>((resolve) => { exit = resolve; });
  return { closed, exit, stop: vi.fn(async () => exit({})) };
}

function lifecycle() {
  const onExit = vi.fn();
  const launch = vi.fn<typeof launchCore>();
  const portReady = vi.fn(async () => false);
  const versionOutput = vi.fn<() => Promise<string>>();
  const manager = new CoreProcessManager('mock.exe', 'mock', vi.fn(), onExit, { launchCore: launch, portReady, versionOutput });
  return { manager, onExit, launch, portReady, versionOutput, settings: createDefaultSettings() };
}

describe('withTunProcessBypass', () => {
  const core = 'C:\\Fixture\\sing-box.exe';
  const alternate = 'C:\\Other\\sing-box.exe';
  const direct = (...paths: string[]) => ({ process_path: paths, action: 'route', outbound: 'direct' });
  const sniff = { action: 'sniff' };
  const config = (rules: unknown, type = 'tun') => JSON.stringify({
    inbounds: [{ type: 'mixed' }, { type }], route: { rules, final: 'proxy' },
  }, null, 2);

  it('prepends trimmed, unique paths before sniff and preserves the rest of the config', () => {
    const input = config([sniff]);
    const output = withTunProcessBypass(input, ['  ' + core, '', core, core.toUpperCase(), alternate]);
    expect(JSON.parse(output)).toEqual(JSON.parse(config([direct(core, alternate), sniff])));
    expect(withTunProcessBypass(output, [core, alternate])).toBe(output);
  });

  it('counts all leading direct rules case-insensitively and only adds missing paths', () => {
    const rules = [direct(core.toUpperCase()), direct(alternate), sniff];
    const input = config(rules);
    expect(withTunProcessBypass(input, [core, alternate])).toBe(input);
    const missing = 'C:\\Third\\sing-box.exe';
    expect(JSON.parse(withTunProcessBypass(input, [core, missing, alternate])).route.rules)
      .toEqual([direct(missing), ...rules]);
  });

  it('does not count restricted rules or matches following sniff or another routing action', () => {
    for (const rules of [
      [{ ...direct(core), network: 'tcp' }, sniff],
      [sniff, direct(core)],
      [{ ...direct(core), outbound: 'proxy' }, direct(core)],
    ]) {
      expect(JSON.parse(withTunProcessBypass(config(rules), [core])).route.rules).toEqual([direct(core), ...rules]);
    }
  });

  it('leaves non-TUN configs, missing rule arrays and empty path lists byte-for-byte unchanged', () => {
    for (const input of [config([sniff], 'socks'), config(undefined), config({}), '{}', 'null']) {
      expect(withTunProcessBypass(input, [core])).toBe(input);
    }
    const input = config([]);
    expect(withTunProcessBypass(input, ['', '  '])).toBe(input);
    expect(withTunProcessBypass(input, [])).toBe(input);
  });
});

describe('core process', () => {
  it('extracts authenticated loopback endpoints and rejects non-loopback controllers', () => {
    const config = (external_controller: string) => JSON.stringify({ experimental: { clash_api: { external_controller, secret: 'fake' } } });
    expect(extractClashEndpoint(config('127.0.0.1:19090'))).toEqual({ port: 19090, secret: 'fake' });
    expect(extractClashEndpoint('{}')).toBeUndefined();
    expect(() => extractClashEndpoint(config('0.0.0.0:19090'))).toThrow('loopback');
    expect(() => extractClashEndpoint(config('127.0.0.1:70000'))).toThrow('loopback');
  });

  it('normalizes colored log entries and selects the probe schema by version', () => {
    expect(parseCoreLog('+0800 2026-01-01 12:00:00 \x1b[33mWARN\x1b[0m sample', 'error'))
      .toMatchObject({ level: 'warn', message: 'sample' });
    expect(probeSchema('1.12.3')).toBe('1.11');
    expect(probeSchema('1.13.0-beta.1')).toBe('modern');
  });

  it('caches successful version checks and refreshes the cache after binary replacement or recovery', async () => {
    const { manager, versionOutput } = lifecycle();
    versionOutput.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
      .mockResolvedValueOnce('sing-box version 1.11.15')
      .mockResolvedValueOnce('sing-box version v1.14.0')
      .mockResolvedValueOnce('invalid')
      .mockResolvedValueOnce('sing-box version 1.11.15');
    expect(await manager.getCoreVersion()).toBeNull();
    expect(await manager.getCoreVersion()).toBe('1.11.15');
    expect(await manager.getCoreVersion()).toBe('1.11.15');
    expect(versionOutput).toHaveBeenCalledTimes(2);
    expect(await manager.refreshCoreVersion()).toBe('1.14.0');
    expect(await manager.getCoreVersion()).toBe('1.14.0');
    expect(manager.getCoreStatus().coreVersion).toBe('1.14.0');
    expect(versionOutput).toHaveBeenCalledTimes(3);
    expect(await manager.refreshCoreVersion()).toBeNull();
    expect(manager.getCoreStatus().coreVersion).toBeUndefined();
    expect(await manager.getCoreVersion()).toBe('1.11.15');
  });

  it('changes the active node only while running and preserves the core lifetime', async () => {
    const { manager, launch, portReady, settings } = lifecycle();
    manager.setActiveNodeId('offline');
    expect(manager.getCoreStatus().nodeId).toBeUndefined();
    const running = fakeChild();
    launch.mockResolvedValueOnce(running);
    portReady.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await manager.startProxy('first', '{}', settings);
    const before = manager.getCoreStatus();
    manager.setActiveNodeId('second');
    expect(manager.getCoreStatus()).toEqual({ ...before, nodeId: 'second' });
    expect(launch).toHaveBeenCalledOnce();
    expect(running.stop).not.toHaveBeenCalled();
    await manager.stopProxy();
    manager.setActiveNodeId('offline');
    expect(manager.getCoreStatus().nodeId).toBeUndefined();
  });

  it('restores hot selection and routing mode when recovering from the original configuration', () => {
    const tags = ['first', 'second'].map(proxyOutboundTag);
    const config = JSON.stringify({
      outbounds: [{ type: 'selector', tag: 'proxy', outbounds: tags, default: tags[0] }],
      experimental: { clash_api: { default_mode: 'Rule' } },
    });
    const settings = createDefaultSettings();
    settings.routingMode = 'global';
    expect(JSON.parse(configForRestart({ config, nodeId: 'second', settings }))).toEqual({
      outbounds: [{ type: 'selector', tag: 'proxy', outbounds: tags, default: tags[1] }],
      experimental: { clash_api: { default_mode: 'Global' } },
    });
    expect(JSON.parse(configForRestart({ config, nodeId: 'missing', settings })).outbounds[0].default).toBe(tags[0]);
  });

  it('sets a persistent cache path only when an enabled cache has no path', () => {
    const runtime = join('test', 'runtime');
    const config = (enabled: boolean, path?: string) => JSON.stringify({ experimental: { cache_file: { enabled, path } } });
    expect(withRuntimeCache(config(true), runtime)).toBe(config(true, join(runtime, 'cache.db')));
    expect(withRuntimeCache(config(true, ''), runtime)).toBe(config(true, join(runtime, 'cache.db')));
    expect(withRuntimeCache(config(true, 'explicit.db'), runtime)).toBe(config(true, 'explicit.db'));
    expect(withRuntimeCache(config(false), runtime)).toBe(config(false));
    expect(withRuntimeCache('{}', runtime)).toBe('{}');
  });

  it('removes the temporary configuration after a spawn failure', async () => {
    const dir = await temporaryDirectory();
    await expect(launchCore(join(dir, 'missing.exe'), dir, '{}', () => {})).rejects.toThrow('CORE_MISSING');
    expect(await readdir(dir)).toEqual([]);
  });

  it('rejects failed startup without also queuing crash recovery and reports a later crash once', async () => {
    const { manager, onExit, launch, portReady, settings } = lifecycle();
    const failed = fakeChild();
    failed.exit({ error: 'failed to bind' });
    launch.mockResolvedValueOnce(failed);
    await expect(manager.startProxy('first', '{}', settings)).rejects.toThrow('failed to bind');
    expect(manager.getCoreStatus()).toMatchObject({ running: false, error: 'failed to bind' });
    expect(onExit).not.toHaveBeenCalled();

    const running = fakeChild();
    launch.mockResolvedValueOnce(running);
    portReady.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await manager.startProxy('second', '{}', settings);
    running.exit({ error: 'lost core' });
    await running.closed;
    expect(onExit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ running: false, error: 'lost core' }));
    expect(manager.getCoreStatus().running).toBe(false);
  });

  it('does not stop a replacement when the previous startup rejects late', async () => {
    const { manager, onExit, launch, portReady, settings } = lifecycle();
    const old = fakeChild();
    const replacement = fakeChild();
    old.stop.mockImplementationOnce(async () => { await old.closed; });
    launch.mockResolvedValueOnce(old).mockResolvedValueOnce(replacement);
    let checking!: () => void;
    const started = new Promise<void>((resolve) => { checking = resolve; });
    portReady.mockResolvedValueOnce(false).mockImplementationOnce(async () => { checking(); return false; });
    const startup = manager.startProxy('old', '{}', settings);
    await started;
    const stopping = manager.stopProxy();
    portReady.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await manager.startProxy('new', '{}', settings);
    old.exit({});
    await expect(startup).rejects.toThrow('exited during startup');
    await stopping;
    expect(replacement.stop).not.toHaveBeenCalled();
    expect(manager.getCoreStatus()).toMatchObject({ running: true, nodeId: 'new' });
    await manager.stopProxy();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('honors cancellation before launch and before tearing down a working core', async () => {
    const { manager, onExit, launch, portReady, settings } = lifecycle();
    const controller = new AbortController();
    portReady.mockImplementationOnce(async () => { controller.abort(); return false; });
    await expect(manager.startProxy('old', '{}', settings, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(launch).not.toHaveBeenCalled();

    const child = fakeChild();
    launch.mockResolvedValueOnce(child);
    portReady.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await manager.startProxy('old', '{}', settings);
    await expect(manager.restartProxy('new', '{}', settings, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(child.stop).not.toHaveBeenCalled();
    expect(manager.getCoreStatus().running).toBe(true);
    await manager.stopProxy();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('detects mixed port conflicts before launching sing-box', async () => {
    const dir = await temporaryDirectory();
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const busyPort = typeof address === 'object' && address ? address.port : 0;
    try {
      const manager = new CoreProcessManager(join(dir, 'sing-box.exe'), dir, () => {}, () => {});
      const settings = { ...createDefaultSettings(), mixedPort: busyPort };
      await expect(manager.startProxy('node-1', '{}', settings)).rejects.toThrow(`PORT_IN_USE:${busyPort}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
