import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  buildNativeApplyPayload, type ProxyValues, runWinInetHelper,
  adminScript, DEFAULT_SYSTEM_PROXY_BYPASS, formatBypass, readProxyScript, WindowsSystemProxy, writeProxyScript,
} from '../main/services/windowsSystemProxy';
import { winInetInterop } from '../main/services/winInet';
import { psString, runPowerShell } from '../main/services/windowsShell';
import { temporaryDirectory } from './fixtures';

describe('WindowsSystemProxy', () => {
  it('bypasses strict loopback forms and precisely the private IPv4 ranges by default', async () => {
    const expected = [
      '<local>', 'localhost', '127.0.0.1', '127.*', '[::1]', '10.*',
      '172.16.*', '172.17.*', '172.18.*', '172.19.*', '172.20.*', '172.21.*', '172.22.*', '172.23.*',
      '172.24.*', '172.25.*', '172.26.*', '172.27.*', '172.28.*', '172.29.*', '172.30.*', '172.31.*', '192.168.*',
    ];
    expect(DEFAULT_SYSTEM_PROXY_BYPASS).toEqual(expected);
    const execute = vi.fn(async (script: string) => script === readProxyScript ? '{}' : '');
    const proxy = new WindowsSystemProxy(await temporaryDirectory(), execute);
    await proxy.set('set', '127.0.0.1', 1234);
    const manual = execute.mock.calls[1][0];
    expect(manual).toContain(`[PrismWinInet]::Apply(3, ${psString('127.0.0.1:1234')}, ${psString(expected.join(';'))}, ${psString('')})`);
    expect(manual.indexOf('[PrismWinInet]::Apply(')).toBeLessThan(manual.indexOf('$key.SetValue('));
    expect(manual.indexOf('$key.SetValue(')).toBeLessThan(manual.indexOf('@(39,37)'));
    await proxy.set('clear', '127.0.0.1', 1234);
    expect(execute.mock.calls[2][0]).toContain(`[PrismWinInet]::Apply(1, ${Array(3).fill(psString('')).join(', ')})`);
    await proxy.set('set', '::1', 1234, ['example.com', 'example.com']);
    expect(execute.mock.calls[3][0]).toContain(`[PrismWinInet]::Apply(3, ${psString('[::1]:1234')}, ${psString('example.com')}`);
  });

  it('brackets bare IPv6 bypasses before deduplication and preserves URLs and ports', () => {
    expect(formatBypass([
      ' <local> ; ::1 ;127.*', '[::1]', 'host:8080', 'http://example.com:8080',
      'fe80::1', 'fc00::*', '[::1]:8080', '2001:db8:0:0:0:0:0:1',
    ])).toBe('<local>;[::1];127.*;host:8080;http://example.com:8080;[fe80::1];[fc00::*];[::1]:8080;[2001:db8:0:0:0:0:0:1]');
  });

  it.each(['flat', 'connection'])('brackets IPv6 only for WinINet when restoring a %s backup', async (kind) => {
    const dir = await temporaryDirectory();
    const flat = '<local>;::1;127.*;';
    const backup = {
      ProxyEnable: 1, AutoDetect: false, ProxyOverride: flat,
      Connection: kind === 'connection'
        ? { Flags: 3, ProxyServer: null, ProxyOverride: 'localhost;::1;fe80::1', AutoConfigURL: null }
        : undefined,
    };
    await writeFile(join(dir, 'system-proxy-recovery.json'), JSON.stringify(backup));
    const execute = vi.fn(async (_script: string) => '');
    await new WindowsSystemProxy(dir, execute).restore();
    const script = execute.mock.calls[0][0];
    const bypass = kind === 'connection' ? 'localhost;[::1];[fe80::1]' : '<local>;[::1];127.*;';
    expect(script).toContain(`[PrismWinInet]::Apply(3, ${psString('')}, ${psString(bypass)}, ${psString('')})`);
    expect(script).toContain(`$key.SetValue('ProxyOverride', [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(flat).toString('base64')}')), 'String')`);
  });

  it.runIf(process.platform === 'win32')('compiles the native API and parses scripts without reading or changing any settings', async () => {
    const scripts = [readProxyScript, writeProxyScript({ ProxyEnable: 1 }), writeProxyScript({}, true)];
    // Only compile the interop definitions and parse the PowerShell bodies. Never invoke them.
    const parse = scripts.map((script) => `[scriptblock]::Create(${psString(script.slice(winInetInterop.length))}) | Out-Null`);
    const result = await runPowerShell([
      "$WarningPreference = 'Stop'", winInetInterop, ...parse,
      '$marshal = [Runtime.InteropServices.Marshal]',
      '[IntPtr]::Size',
      '$marshal::SizeOf([type][PrismWinInet+INTERNET_PER_CONN_OPTION_UNION])',
      '$marshal::SizeOf([type][PrismWinInet+INTERNET_PER_CONN_OPTION])',
      "$marshal::OffsetOf([type][PrismWinInet+INTERNET_PER_CONN_OPTION], 'Value').ToInt32()",
      '$marshal::SizeOf([type][PrismWinInet+INTERNET_PER_CONN_OPTION_LIST])',
      "$marshal::OffsetOf([type][PrismWinInet+INTERNET_PER_CONN_OPTION_LIST], 'pOptions').ToInt32()",
    ].join('\n'));
    const layout = result.trim().split(/\s+/).map(Number);
    expect(layout).toEqual(layout[0] === 8 ? [8, 8, 16, 8, 32, 24] : [4, 8, 12, 4, 20, 16]);
  }, 20_000);

  it('builds fixed HKCU and WinINET commands with normalized bypass values', () => {
    expect(readProxyScript).toContain('CurrentUser.OpenSubKey');
    expect(readProxyScript).toContain('Internet Settings');
    expect(formatBypass([' <local> ;localhost', '', '<local>', '127.*'])).toBe('<local>;localhost;127.*');
    const script = writeProxyScript({ ProxyEnable: 1, ProxyOverride: "'; Write-Output injected" });
    expect(script).toContain("SetValue('ProxyEnable', 1, 'DWord')");
    expect(script).toContain('InternetSetOptionW');
    expect(script).toContain('INTERNET_OPTION_PER_CONNECTION_OPTION = 75');
    expect(script).toContain('InternetSetOptionW(IntPtr.Zero, INTERNET_OPTION_PER_CONNECTION_OPTION, ref list, size)');
    expect(readProxyScript).toContain('INTERNET_PER_CONN_FLAGS_UI');
    expect(readProxyScript).toContain('InternetQueryOptionW(IntPtr.Zero');
    expect(readProxyScript).toContain('GlobalFree(value)');
    expect(script).toContain('@(39,37)');
    expect(script).not.toContain('Write-Output injected');
  });

  it('restores independent WinINet flags, a disabled PAC and missing flat keys after a crash', async () => {
    const dir = await temporaryDirectory();
    const previous = {
      ProxyEnable: 0, ProxyOverride: '', AutoDetect: true,
      Connection: { Flags: 9, ProxyServer: 'example.com:8080', ProxyOverride: null, AutoConfigURL: 'https://example.com/p.pac' },
    };
    const execute = vi.fn(async (script: string) => script === readProxyScript ? JSON.stringify(previous) : '');
    const proxy = new WindowsSystemProxy(dir, execute);
    await proxy.set('set', '127.0.0.1', 1234);
    await proxy.set('set', '127.0.0.1', 2345);
    const backup = JSON.parse(await readFile(join(dir, 'system-proxy-recovery.json'), 'utf8'));
    expect(backup).toEqual(previous);
    await new WindowsSystemProxy(dir, execute).restore();
    const restore = execute.mock.calls[3][0];
    expect(restore).toContain(`[PrismWinInet]::Apply(9, ${psString('example.com:8080')}, ${psString('')}, ${psString(previous.Connection.AutoConfigURL)})`);
    expect(restore).toContain("DeleteValue('ProxyServer', $false)");
    expect(restore).toContain("DeleteValue('AutoConfigURL', $false)");
    expect(restore).toContain("SetValue('ProxyOverride', ");
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([[true, 15], [false, 7], [1, 15], [0, 7]] as const)('honors AutoDetect=%s in flat journals', (AutoDetect, flags) => {
    const script = writeProxyScript({ ProxyEnable: 1, AutoConfigURL: 'https://example.com/p.pac', AutoDetect }, true);
    expect(script).toContain(`[PrismWinInet]::Apply(${flags},`);
    expect(writeProxyScript({ ProxyEnable: 1 }, true)).toContain('[PrismWinInet]::Read().Flags -band 8');
  });

  it('serializes crash restoration behind an in-flight apply and ahead of reconnect', async () => {
    const dir = await temporaryDirectory();
    const original = { ProxyEnable: 0, AutoDetect: true };
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let begun!: () => void;
    const applying = new Promise<void>((resolve) => { begun = resolve; });
    const execute = vi.fn(async (script: string) => {
      if (script === readProxyScript) return JSON.stringify(original);
      if (script.includes(psString('127.0.0.1:1234'))) { begun(); await blocked; }
      return '';
    });
    const proxy = new WindowsSystemProxy(dir, execute);
    const first = proxy.set('set', '127.0.0.1', 1234);
    await applying;
    const crash = proxy.restore();
    const second = proxy.set('set', '127.0.0.1', 2345);
    expect(execute).toHaveBeenCalledTimes(2);
    release();
    await Promise.all([first, crash, second]);
    expect(execute.mock.calls[2][0]).toBe(writeProxyScript(original, true));
    expect(execute.mock.calls[3][0]).toBe(readProxyScript);
    expect(execute.mock.calls[4][0]).toContain(psString('127.0.0.1:2345'));
    expect(await readdir(dir)).toEqual(['system-proxy-recovery.json']);
    await proxy.set('keep', '', 0);
    expect(await readdir(dir)).toEqual([]);
  });

  it('retains the journal on failed restore and rejects malformed recovery data before PowerShell runs', async () => {
    const dir = await temporaryDirectory();
    const path = join(dir, 'system-proxy-recovery.json');
    const execute = vi.fn(async () => '').mockRejectedValueOnce(new Error('notification failed'));
    const proxy = new WindowsSystemProxy(dir, execute);
    await writeFile(path, '{"ProxyEnable":0,"AutoDetect":true}');
    await expect(proxy.restore()).rejects.toThrow('notification failed');
    expect(await readdir(dir)).toEqual(['system-proxy-recovery.json']);
    await proxy.restore();
    expect(await readdir(dir)).toEqual([]);
    for (const bad of [{ AutoDetect: '1' }, { Connection: { Flags: '1); exit' } }, { Unknown: true }]) {
      await writeFile(path, JSON.stringify(bad));
      await expect(proxy.restore()).rejects.toThrow('Invalid');
    }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('retries an active restore once before reconnect and keeps the original backup if both attempts fail', async () => {
    const dir = await temporaryDirectory();
    const original = { ProxyEnable: 0, AutoDetect: true };
    const restore = writeProxyScript(original, true);
    const execute = vi.fn(async (script: string) => script === readProxyScript ? JSON.stringify(original) : '');
    const proxy = new WindowsSystemProxy(dir, execute);
    await proxy.set('set', '127.0.0.1', 1234);
    execute.mockRejectedValueOnce(new Error('transient failure'));
    await Promise.all([proxy.restore(), proxy.set('set', '127.0.0.1', 2345)]);
    expect(execute.mock.calls.slice(2, 5)).toEqual([[restore], [restore], [readProxyScript]]);
    expect(execute.mock.calls[5][0]).toContain(psString('127.0.0.1:2345'));
    execute.mockRejectedValue(new Error('persistent failure'));
    await expect(proxy.restore()).rejects.toThrow('persistent failure');
    expect(execute).toHaveBeenCalledTimes(8);
    expect(JSON.parse(await readFile(join(dir, 'system-proxy-recovery.json'), 'utf8'))).toEqual(original);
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

describe('WinINET helper', () => {
  const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');

  it('clears PAC and automatic detection for manual set and clear', () => {
    const pac = 'https://example.com/proxy.pac';
    const server = '127.0.0.1:8080';
    const bypass = formatBypass(['::1', 'example.com']);
    expect(buildNativeApplyPayload({
      ProxyEnable: 1, ProxyServer: server, ProxyOverride: bypass, AutoConfigURL: pac, AutoDetect: true,
    }, false).split('\n')).toEqual([
      'flags=3', `connServer=${encode(server)}`, `connBypass=${encode('[::1];example.com')}`, 'connPac=',
      'flat.ProxyEnable=set:1', `flat.ProxyServer=set:${encode(server)}`, `flat.ProxyOverride=set:${encode(bypass)}`,
      'flat.AutoConfigURL=del',
    ]);
    expect(buildNativeApplyPayload({ ProxyEnable: 0, AutoConfigURL: pac }, false).split('\n')).toEqual([
      'flags=1', 'connServer=', 'connBypass=', 'connPac=', 'flat.ProxyEnable=set:0',
      'flat.ProxyServer=del', 'flat.ProxyOverride=del', 'flat.AutoConfigURL=del',
    ]);
  });

  it('restores legacy WPAD and brackets IPv6 without changing the original flat keys', () => {
    const values = { ProxyEnable: 1, ProxyOverride: '::1;example.com', AutoConfigURL: 'https://example.com/测试.pac' };
    expect(buildNativeApplyPayload(values, true).split('\n')).toEqual([
      'flags=7', 'preserveAutoDetect=1', 'connServer=', `connBypass=${encode('[::1];example.com')}`,
      `connPac=${encode(values.AutoConfigURL)}`, 'flat.ProxyEnable=set:1', 'flat.ProxyServer=del',
      `flat.ProxyOverride=set:${encode(values.ProxyOverride)}`, `flat.AutoConfigURL=set:${encode(values.AutoConfigURL)}`,
    ]);
    for (const AutoDetect of [true, false, 1, 0] as const) {
      const payload = buildNativeApplyPayload({ ...values, AutoDetect }, true);
      expect(payload.split('\n')[0]).toBe(AutoDetect ? 'flags=15' : 'flags=7');
      expect(payload).not.toContain('preserveAutoDetect');
    }
  });

  it('preserves an independent connection, a disabled PAC, empty and absent flat values', () => {
    const pac = 'https://example.com/proxy.pac';
    const payload = buildNativeApplyPayload({
      ProxyOverride: '', Connection: { Flags: 9, ProxyServer: null, ProxyOverride: '::1', AutoConfigURL: pac },
    }, true);
    expect(payload.split('\n')).toEqual([
      'flags=9', 'connServer=', `connBypass=${encode('[::1]')}`, `connPac=${encode(pac)}`,
      'flat.ProxyEnable=del', 'flat.ProxyServer=del', 'flat.ProxyOverride=set:', 'flat.AutoConfigURL=del',
    ]);
  });

  it('rejects malformed backups before invoking the helper', () => {
    expect(() => buildNativeApplyPayload({ ProxyEnable: 1.5 }, true)).toThrow('Invalid ProxyEnable');
    expect(() => buildNativeApplyPayload({ ProxyServer: 'example.com\0' }, true)).toThrow('Invalid ProxyServer');
    expect(() => buildNativeApplyPayload({
      Connection: { Flags: -1, ProxyServer: null, ProxyOverride: null, AutoConfigURL: null },
    }, true)).toThrow('Invalid WinINet');
  });

  const source = fileURLToPath(new URL('../native/prismflow-wininet.cs', import.meta.url));
  it('keeps the audited interop identical in both implementations', async () => {
    const interop = winInetInterop.slice(winInetInterop.indexOf('using System;'), winInetInterop.lastIndexOf("'@"));
    expect((await readFile(source, 'utf8')).replace(/\r\n/g, '\n')).toContain(interop.replace(/\r\n/g, '\n'));
  });

  async function nativeHelper() {
    let helper = fileURLToPath(new URL('../../dist/bin/prismflow-wininet.exe', import.meta.url));
    if (!existsSync(helper)) {
      const compiler = ['Framework64', 'Framework']
        .map((framework) => join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe'))
        .find(existsSync);
      if (!compiler) throw new Error('Missing .NET Framework compiler');
      helper = join(await temporaryDirectory(), 'prismflow-wininet.exe');
      execFileSync(compiler, ['/nologo', '/optimize+', '/platform:anycpu', '/target:exe', `/out:${helper}`, source],
        { windowsHide: true });
    }
    return helper;
  }

  it.runIf(process.platform === 'win32')('checks native layout and admin status', async () => {
    const helper = await nativeHelper();
    const layout = (await runWinInetHelper(helper, 'layout')).trim().split(/\s+/).map(Number);
    expect(layout).toEqual(layout[0] === 8 ? [8, 8, 16, 8, 32, 24] : [4, 8, 12, 4, 20, 16]);
    expect((await runWinInetHelper(helper, 'is-admin')).trim()).toMatch(/^(true|false)$/);
  }, 60_000);

  // Keep the real HKCU snapshot out of the self-contained Windows unit tests.
  const liveSnapshot = process.platform === 'win32' && process.env.PRISMFLOW_TEST_SYSTEM_PROXY_READ === '1';
  it.runIf(liveSnapshot)('checks the read-only system proxy snapshot', async () => {
    const json = await runWinInetHelper(await nativeHelper(), 'read');
    const values = JSON.parse(json) as ProxyValues;
    expect(typeof values.Connection?.Flags).toBe('number');
    expect(values.AutoDetect).toBe(Boolean((values.Connection?.Flags ?? 0) & 8));
    expect(() => buildNativeApplyPayload(values, true)).not.toThrow();
  }, 60_000);
});
