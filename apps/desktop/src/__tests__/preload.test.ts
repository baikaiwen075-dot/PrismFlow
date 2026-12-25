import type { PrismBridge, TestBatchProgress, WebDavSyncConfig } from '@prismflow/core';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { batchChannel, channel } from '../ipc';

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(name: string, bridge: PrismBridge) => void>(),
  invoke: vi.fn<(name: string, ...args: unknown[]) => Promise<unknown>>(),
  events: undefined as EventEmitter | undefined,
}));
vi.mock('electron', () => {
  const events = new EventEmitter();
  electron.events = events;
  return {
    contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
    ipcRenderer: {
      invoke: electron.invoke,
      on: events.on.bind(events),
      removeListener: events.removeListener.bind(events),
    },
  };
});

it('keeps progress scoped per batch and removes progress and telemetry listeners', async () => {
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  electron.invoke.mockImplementation((_method, id) => new Promise((resolve, reject) => {
    pending.set(String(id), { resolve, reject });
  }));
  await import('../preload/index');
  const [name, bridge] = electron.exposeInMainWorld.mock.calls[0];
  expect(name).toBe('prismBridge');
  const first = vi.fn();
  const second = vi.fn();
  const firstBatch = bridge.testTcping([], 500, 1, first);
  const secondBatch = bridge.testTcping([], 500, 1, second);
  const [firstId, secondId] = pending.keys();
  const count: TestBatchProgress = { kind: 'tcping', completed: 1, total: 1 };
  const events = electron.events!;
  events.emit(batchChannel(secondId), {}, count);
  expect(second).toHaveBeenCalledWith(count);
  expect(first).not.toHaveBeenCalled();

  pending.get(firstId)?.resolve([]);
  pending.get(secondId)?.reject(new Error('batch failed'));
  await expect(firstBatch).resolves.toEqual([]);
  await expect(secondBatch).rejects.toThrow('batch failed');
  expect(events.listenerCount(batchChannel(firstId))).toBe(0);
  expect(events.listenerCount(batchChannel(secondId))).toBe(0);

  const receive = vi.fn();
  const remove = bridge.onTraffic(receive);
  const tick = { upBps: 1, downBps: 2, upTotal: 3, downTotal: 4 };
  events.emit(channel('traffic'), {}, tick);
  expect(receive).toHaveBeenCalledWith(tick);
  remove();
  expect(events.listenerCount(channel('traffic'))).toBe(0);
});

it('forwards hot switches, snapshots and lifecycle events and removes their listeners', async () => {
  const snapshot = { history: [], logs: [] };
  electron.invoke.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(snapshot);
  await import('../preload/index');
  const [, bridge] = electron.exposeInMainWorld.mock.lastCall!;
  await expect(bridge.selectNode!('first', 'node-1')).resolves.toBe(true);
  await expect(bridge.setRoutingMode!('direct')).resolves.toBe(false);
  await expect(bridge.getTelemetrySnapshot!()).resolves.toEqual(snapshot);
  expect(electron.invoke.mock.calls).toEqual([
    [channel('selectNode'), 'first', 'node-1'],
    [channel('setRoutingMode'), 'direct'],
    [channel('getTelemetrySnapshot')],
  ]);

  const status = vi.fn();
  const state = vi.fn();
  const offStatus = bridge.onStatusChange!(status);
  const offState = bridge.onStateChange!(state);
  const events = electron.events!;
  events.emit(channel('statusChange'), {}, { running: false });
  events.emit(channel('stateChange'), {}, { nodes: [] });
  expect(status).toHaveBeenCalledExactlyOnceWith({ running: false });
  expect(state).toHaveBeenCalledExactlyOnceWith({ nodes: [] });
  offStatus();
  offState();
  expect(events.listenerCount(channel('statusChange'))).toBe(0);
  expect(events.listenerCount(channel('stateChange'))).toBe(0);
});

it('forwards all updater methods to the corresponding IPC channels', async () => {
  electron.invoke.mockReset().mockResolvedValue(undefined);
  const repo = 'example/prismflow-test';
  const url = `https://github.com/${repo}/releases/tag/v0.2.0`;
  electron.invoke.mockResolvedValueOnce('0.1.0')
    .mockResolvedValueOnce({ releaseUrl: url })
    .mockResolvedValueOnce({ currentVersion: '1.14.8', latestVersion: '1.14.9', hasUpdate: true })
    .mockResolvedValueOnce({ started: true, version: '0.2.0', action: 'restarting' });
  await import('../preload/index');
  const [, bridge] = electron.exposeInMainWorld.mock.calls[0];
  await expect(bridge.getAppVersion()).resolves.toBe('0.1.0');
  await expect(bridge.checkAppUpdate(repo)).resolves.toMatchObject({ releaseUrl: url });
  await expect(bridge.checkCoreUpdate!()).resolves.toMatchObject({ hasUpdate: true });
  await expect(bridge.installAppUpdate!(repo)).resolves.toMatchObject({ action: 'restarting' });
  await expect(bridge.openExternalUrl(url)).resolves.toBeUndefined();
  expect(electron.invoke.mock.calls).toEqual([
    [channel('getAppVersion')],
    [channel('checkAppUpdate'), repo],
    [channel('checkCoreUpdate')],
    [channel('installAppUpdate'), repo],
    [channel('openExternalUrl'), url],
  ]);
});

it('forwards Windows elevation and screen capture to the corresponding IPC channels', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    vi.resetModules();
    electron.invoke.mockReset().mockResolvedValueOnce(undefined).mockResolvedValueOnce(['data:image/png;base64,AAAA']);
    await import('../preload/index');
    const [, bridge] = electron.exposeInMainWorld.mock.lastCall!;
    await expect(bridge.relaunchAsAdmin!()).resolves.toBeUndefined();
    await expect(bridge.captureScreenQrImages!()).resolves.toEqual(['data:image/png;base64,AAAA']);
    expect(electron.invoke.mock.calls).toEqual([[channel('relaunchAsAdmin')], [channel('captureScreenQrImages')]]);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

it('forwards WebDAV, rule-set cache and native theme methods', async () => {
  const config: WebDavSyncConfig = {
    enabled: true, endpoint: 'https://example.com/dav', username: 'test', password: 'fake',
    remotePath: '/prismflow.json',
  };
  const payload = '{"test":true}';
  const cache = { exists: true, sizeBytes: 50, updatedAt: 1 };
  electron.invoke.mockReset().mockResolvedValue(undefined)
    .mockResolvedValueOnce({ ok: true, status: 207 })
    .mockResolvedValueOnce({ ok: true, syncedAt: 1 })
    .mockResolvedValueOnce({ payload })
    .mockResolvedValueOnce(cache);
  await import('../preload/index');
  const [, bridge] = electron.exposeInMainWorld.mock.lastCall!;
  await expect(bridge.webdavTest!(config)).resolves.toEqual({ ok: true, status: 207 });
  await expect(bridge.webdavUpload!(config, payload)).resolves.toEqual({ ok: true, syncedAt: 1 });
  await expect(bridge.webdavDownload!(config)).resolves.toEqual({ payload });
  await expect(bridge.getRuleSetCacheInfo!()).resolves.toEqual(cache);
  await bridge.refreshRuleSetCache!();
  await bridge.syncNativeTheme!('dark');
  expect(electron.invoke.mock.calls).toEqual([
    [channel('webdavTest'), config],
    [channel('webdavUpload'), config, payload],
    [channel('webdavDownload'), config],
    [channel('getRuleSetCacheInfo')],
    [channel('refreshRuleSetCache')],
    [channel('syncNativeTheme'), 'dark'],
  ]);
});
