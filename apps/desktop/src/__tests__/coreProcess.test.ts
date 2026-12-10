import { createServer } from 'node:net';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createDefaultSettings } from '@prismflow/core';
import { describe, expect, it } from 'vitest';
import { CoreProcessManager, extractClashEndpoint, launchCore, parseCoreLog, probeSchema, withRuntimeCache } from '../main/services/coreProcess';
import { temporaryDirectory } from './fixtures';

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
