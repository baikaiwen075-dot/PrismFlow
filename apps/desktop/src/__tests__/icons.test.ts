import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { beforeAll, expect, it, vi } from 'vitest';
import { resolveTrayColorState, setWindowStatusIcon, type TrayColorState } from '../main/services/trayManager';

vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => fileURLToPath(new URL('../../', import.meta.url)) },
}));

const dist = new URL('../../dist/', import.meta.url);
const colors = {
  idle: [0x00, 0x7a, 0xff],
  core: [0x00, 0x7a, 0xff],
  proxy: [0xff, 0x3b, 0x30],
  tun: [0xaf, 0x52, 0xde],
};

function rgba(png: Buffer, width: number, x: number, y: number): number[] {
  // The generator writes one IDAT chunk and uses PNG filter type 0.
  expect(png.toString('ascii', 37, 41)).toBe('IDAT');
  const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  const offset = y * (1 + 4 * width) + 1 + x * 4;
  return [...pixels.subarray(offset, offset + 4)];
}

beforeAll(() => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/build.mjs', import.meta.url))], {
    windowsHide: true,
  });
}, 15_000);

it('switches from TUN to system proxy and uses blue for core-only or disconnected states', () => {
  expect(resolveTrayColorState(true, 'set', true)).toBe('tun');
  expect(resolveTrayColorState(true, 'set', false)).toBe('proxy');
  expect(resolveTrayColorState(true, 'clear', false)).toBe('core');
  expect(resolveTrayColorState(true, 'keep', false)).toBe('core');
  expect(resolveTrayColorState(false, 'set', true)).toBe('idle');
});

it('builds four state ICOs with valid 16, 32, 48 and 256 px PNG frames', () => {
  for (const [state, color] of Object.entries(colors)) {
    const ico = readFileSync(new URL('icons/' + state + '.ico', dist));
    expect([...ico.subarray(0, 6)]).toEqual([0, 0, 1, 0, 4, 0]);
    let end = 6 + 4 * 16;
    for (const [index, size] of [16, 32, 48, 256].entries()) {
      const entry = 6 + index * 16;
      expect([...ico.subarray(entry, entry + 8)]).toEqual([size % 256, size % 256, 0, 0, 1, 0, 32, 0]);
      const length = ico.readUInt32LE(entry + 8);
      const offset = ico.readUInt32LE(entry + 12);
      expect(offset).toBe(end);
      end += length;
      const png = ico.subarray(offset, end);
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
      expect(rgba(png, size, size / 4, size / 4)).toEqual([...color, 255]);
    }
    expect(end).toBe(ico.length);
    if (state === 'idle') {
      expect(readFileSync(new URL('icon.ico', dist)).equals(ico)).toBe(true);
    }
  }
});

it('applies the full state icon and a matching Windows taskbar app ID without overlays', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  const resourcesPath = fileURLToPath(dist);
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resourcesPath });
  try {
    const window = { setIcon: vi.fn(), setOverlayIcon: vi.fn(), setAppDetails: vi.fn() };
    for (const state of Object.keys(colors) as TrayColorState[]) {
      setWindowStatusIcon(window as unknown as Electron.BrowserWindow, state);
      const path = join(resourcesPath, 'icons', `${state}.ico`);
      expect(window.setIcon).toHaveBeenLastCalledWith(path);
      expect(window.setOverlayIcon).toHaveBeenLastCalledWith(null, '');
      expect(window.setAppDetails).toHaveBeenLastCalledWith({
        appId: `net.prismflow.desktop.state.${state}`, appIconPath: path, appIconIndex: 0,
        relaunchDisplayName: 'PrismFlow', relaunchCommand: `"${process.execPath}"`,
      });
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
    if (resources) Object.defineProperty(process, 'resourcesPath', resources);
    else Reflect.deleteProperty(process, 'resourcesPath');
  }
});
