import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  adminScript, formatBypass, readProxyScript, WindowsSystemProxy, writeProxyScript,
} from '../main/services/windowsSystemProxy';
import { temporaryDirectory } from './fixtures';

describe('WindowsSystemProxy', () => {
  it('builds fixed HKCU and WinINET commands with normalized bypass values', () => {
    expect(readProxyScript).toContain('CurrentUser.OpenSubKey');
    expect(readProxyScript).toContain('Internet Settings');
    expect(formatBypass([' <local> ;localhost', '', '<local>', '127.*'])).toBe('<local>;localhost;127.*');
    const script = writeProxyScript({ ProxyEnable: 1, ProxyOverride: "'; Write-Output injected" });
    expect(script).toContain("SetValue('ProxyEnable', 1, 'DWord')");
    expect(script).toContain('InternetSetOptionW');
    expect(script).toContain('@(39,37)');
    expect(script).not.toContain('Write-Output injected');
  });

  it('snapshots once, preserves absent values and restores from a fresh instance', async () => {
    const dir = await temporaryDirectory();
    const previous = { ProxyEnable: 1, ProxyServer: 'example.com:8888' };
    const execute = vi.fn(async (script: string) => script === readProxyScript ? JSON.stringify(previous) : '');
    const proxy = new WindowsSystemProxy(dir, execute);
    await proxy.set('set', '127.0.0.1', 10808);
    await proxy.set('clear', '127.0.0.1', 10808);
    expect(execute.mock.calls.filter(([script]) => script === readProxyScript)).toHaveLength(1);
    expect(JSON.parse(await readFile(join(dir, 'system-proxy-recovery.json'), 'utf8'))).toEqual(previous);
    const restarted = new WindowsSystemProxy(dir, execute);
    await restarted.restore();
    expect(execute).toHaveBeenLastCalledWith(writeProxyScript(previous, true));
    expect(writeProxyScript(previous, true)).toContain("DeleteValue('ProxyOverride', $false)");
    expect(await readdir(dir)).toEqual([]);
    await restarted.restore();
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('snapshots and restores AutoConfigURL (PAC) while clearing it during manual set and clear', async () => {
    const dir = await temporaryDirectory();
    const previous = { ProxyEnable: 0, AutoConfigURL: 'http://pac.example.com/proxy.pac' };
    const execute = vi.fn(async (script: string) => script === readProxyScript ? JSON.stringify(previous) : '');
    const proxy = new WindowsSystemProxy(dir, execute);
    await proxy.set('set', '127.0.0.1', 10808);
    expect(execute.mock.calls[1][0]).toContain("DeleteValue('AutoConfigURL', $false)");
    await proxy.set('clear', '127.0.0.1', 10808);
    expect(execute.mock.calls[2][0]).toContain("DeleteValue('AutoConfigURL', $false)");
    await proxy.restore();
    expect(execute).toHaveBeenLastCalledWith(writeProxyScript(previous, true));
    expect(writeProxyScript(previous, true)).toContain(
      `SetValue('AutoConfigURL', [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(previous.AutoConfigURL, 'utf8').toString('base64')}')), 'String')`,
    );
  });

  it('restores after a failed change and validates addresses before executing commands', async () => {
    const dir = await temporaryDirectory();
    const execute = vi.fn(async (script: string) => {
      if (script === readProxyScript) return '{}';
      if (script === adminScript) return 'True\r\n';
      if (script.includes("SetValue('ProxyEnable', 1")) throw new Error('refresh failed');
      return '';
    });
    const proxy = new WindowsSystemProxy(dir, execute);
    await expect(proxy.set('set', '127.0.0.1', 70000)).rejects.toThrow('Invalid system proxy address');
    expect(execute).not.toHaveBeenCalled();
    await expect(proxy.set('set', '127.0.0.1', 1234)).rejects.toThrow('refresh failed');
    expect(execute).toHaveBeenLastCalledWith(writeProxyScript({}, true));
    expect(await readdir(dir)).toEqual([]);
    expect(await proxy.checkAdminPrivileges()).toBe(true);
  });
});
