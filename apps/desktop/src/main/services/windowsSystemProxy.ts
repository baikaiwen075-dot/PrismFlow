import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SystemProxyMode } from '@prismflow/core';
import { isMissing, writeAtomic } from './stateStore';

type Command = (script: string) => Promise<string>;
const names = ['ProxyServer', 'ProxyOverride', 'ProxyEnable'] as const;
type ProxyValues = Partial<Record<typeof names[number], string | number>>;
const registry = String.raw`Software\Microsoft\Windows\CurrentVersion\Internet Settings`;
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const openKey = (write: boolean) =>
  `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(${quote(registry)}, $${write})`;

export const readProxyScript = `${openKey(false)}
$values = @{}
try {
  foreach ($name in @('ProxyEnable','ProxyServer','ProxyOverride')) {
    if ($key.GetValueNames() -contains $name) {
      $values[$name] = $key.GetValue($name)
    }
  }
} finally { $key.Dispose() }
ConvertTo-Json -InputObject $values -Compress`;

const notify = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PrismWinInet {
  [DllImport("wininet.dll", SetLastError=true)]
  public static extern bool InternetSetOptionW(IntPtr handle, int option, IntPtr buffer, int length);
}
'@
foreach ($option in @(39,37)) {
  if (-not [PrismWinInet]::InternetSetOptionW([IntPtr]::Zero, $option, [IntPtr]::Zero, 0)) {
    throw "InternetSetOptionW failed for option $option"
  }
}`;

export const adminScript = `$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`;

export function formatBypass(bypass: string[]): string {
  return [...new Set(bypass.flatMap((item) => item.split(';')).map((item) => item.trim()).filter(Boolean))].join(';');
}

export function writeProxyScript(values: ProxyValues, restore = false): string {
  const changes: string[] = [];
  for (const name of names) {
    const value = values[name];
    const key = quote(name);
    if (value === undefined) {
      if (restore) changes.push(`$key.DeleteValue(${key}, $false)`);
    } else if (name === 'ProxyEnable') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('Invalid ProxyEnable value');
      changes.push(`$key.SetValue(${key}, ${value}, 'DWord')`);
    } else {
      if (typeof value !== 'string') throw new Error(`Invalid ${name} value`);
      const encoded = Buffer.from(value).toString('base64');
      changes.push(`$key.SetValue(${key}, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')), 'String')`);
    }
  }
  return [openKey(true), 'try {', ...changes, '} finally { $key.Dispose() }', notify].join('\n');
}

export async function runPowerShell(script: string): Promise<string> {
  const encoded = Buffer.from("$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n" + script, 'utf16le').toString('base64');
  const { stdout } = await promisify(execFile)('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 60_000 });
  return stdout;
}

export class WindowsSystemProxy {
  private backup?: ProxyValues;
  private readonly journal: string;

  constructor(userData: string, private readonly execute: Command = runPowerShell) {
    this.journal = join(userData, 'system-proxy-recovery.json');
  }

  async set(mode: SystemProxyMode, host: string, port: number, bypass = ['<local>', 'localhost', '127.*', '[::1]']): Promise<void> {
    if (mode === 'keep') return this.restore();
    if (mode !== 'clear' && mode !== 'set') throw new Error('Invalid system proxy mode');
    if (mode === 'set' && (!/^[\w.:[\]-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error('Invalid system proxy address');
    }
    const server = host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
    const script = writeProxyScript(mode === 'set'
      ? { ProxyServer: server, ProxyOverride: formatBypass(bypass), ProxyEnable: 1 }
      : { ProxyEnable: 0 });
    if (!this.backup) {
      const backup = await this.readBackup() ?? JSON.parse(await this.execute(readProxyScript)) as ProxyValues;
      writeProxyScript(backup, true);
      await writeAtomic(this.journal, JSON.stringify(backup));
      this.backup = backup;
    }
    try {
      await this.execute(script);
    } catch (error) {
      await this.restore();
      throw error;
    }
  }

  async restore(): Promise<void> {
    const backup = this.backup ?? await this.readBackup();
    if (backup === undefined) return;
    await this.execute(writeProxyScript(backup, true));
    await rm(this.journal, { force: true });
    this.backup = undefined;
  }

  async checkAdminPrivileges(): Promise<boolean> {
    return /^true$/i.test((await this.execute(adminScript)).trim());
  }

  private async readBackup(): Promise<ProxyValues | undefined> {
    try {
      const values = JSON.parse(await readFile(this.journal, 'utf8')) as ProxyValues | null;
      if (!values || typeof values !== 'object' || Array.isArray(values) ||
        Object.keys(values).some((name) => !names.some((known) => known === name))) {
        throw new Error('Invalid system proxy recovery file');
      }
      return values;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }
}
