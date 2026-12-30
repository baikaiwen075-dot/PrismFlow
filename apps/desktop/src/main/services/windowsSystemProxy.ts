import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { SystemProxyMode } from '@prismflow/core';
import { isMissing, writeAtomic } from './stateStore';
import { winInetInterop } from './winInet';
import { psString, runPowerShell } from './windowsShell';

type Command = (script: string) => Promise<string>;
const strings = ['ProxyServer', 'ProxyOverride', 'AutoConfigURL'] as const;
const names = [...strings, 'ProxyEnable'] as const;
export type ProxyValues = Partial<Record<typeof strings[number], string>> & {
  ProxyEnable?: number;
  AutoDetect?: boolean | 0 | 1;
  // WinINet can retain different values from the flat registry keys, e.g. a disabled PAC.
  Connection?: { Flags: number } & Record<typeof strings[number], string | null>;
};
export const DEFAULT_SYSTEM_PROXY_BYPASS = [
  '<local>', 'localhost', '127.0.0.1', '127.*', '[::1]', '10.*',
  ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`), '192.168.*',
] as const;
const registry = String.raw`Software\Microsoft\Windows\CurrentVersion\Internet Settings`;
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const openKey = (write: boolean) =>
  `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(${quote(registry)}, $${write})`;

export const readProxyScript = `${winInetInterop}
$connection = [PrismWinInet]::Read()
$values = @{ Connection = $connection; AutoDetect = [bool]($connection.Flags -band 8) }
${openKey(false)}
try {
  foreach ($name in @('ProxyEnable','ProxyServer','ProxyOverride','AutoConfigURL')) {
    if ($key.GetValueNames() -contains $name) {
      $values[$name] = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    }
  }
} finally { $key.Dispose() }
ConvertTo-Json -InputObject $values -Depth 3 -Compress`;

const notify = `foreach ($option in @(39,37)) {
  if (-not [PrismWinInet]::InternetSetOptionW([IntPtr]::Zero, $option, [IntPtr]::Zero, 0)) {
    throw "InternetSetOptionW failed for option $option"
  }
}`;

export const adminScript = `$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`;

// WinINet treats unbracketed colons as port separators, even in IPv6 wildcards.
function bracketBypassIPv6(entry: string): string {
  if (entry.includes('://') || entry.includes('[') || entry.includes(']')) return entry;
  return entry.indexOf(':') !== entry.lastIndexOf(':') ? `[${entry.trim()}]` : entry;
}

export function formatBypass(bypass: readonly string[]): string {
  const entries = bypass.flatMap((item) => item.split(';')).map((item) => item.trim()).filter(Boolean);
  return [...new Set(entries.map(bracketBypassIPv6))].join(';');
}

function parseBackup(json: string): ProxyValues {
  const values = JSON.parse(json) as ProxyValues | null;
  if (!values || typeof values !== 'object' || Array.isArray(values) ||
      Object.keys(values).some((name) => ![...names, 'AutoDetect', 'Connection'].includes(name))) {
    throw new Error('Invalid system proxy recovery file');
  }
  return values;
}

function prepareSettings(values: ProxyValues, restore: boolean) {
  const flat = { ...values };
  if (!restore) delete flat.AutoConfigURL;
  for (const key of strings) {
    if (flat[key] !== undefined && (typeof flat[key] !== 'string' || flat[key].includes('\0'))) {
      throw new Error(`Invalid ${key} value`);
    }
  }
  const enabled = flat.ProxyEnable;
  if (enabled !== undefined && (!Number.isInteger(enabled) || enabled < -0x80000000 || enabled > 0x7fffffff)) {
    throw new Error('Invalid ProxyEnable value');
  }
  const { Connection: connection, AutoDetect: auto } = values;
  if (auto !== undefined && typeof auto !== 'boolean' && auto !== 0 && auto !== 1) {
    throw new Error('Invalid AutoDetect value');
  }
  if (connection !== undefined && (!connection || !Number.isInteger(connection.Flags) ||
      connection.Flags < 0 || connection.Flags > 0x7fffffff ||
      strings.some((key) => connection[key] !== null &&
        (typeof connection[key] !== 'string' || connection[key].includes('\0'))))) {
    throw new Error('Invalid WinINet connection settings');
  }
  // PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY. Only a restore may enable PAC or WPAD.
  const manual = enabled ? 3 : 1;
  const flatFlags = manual | (flat.AutoConfigURL ? 4 : 0) | (auto ? 8 : 0);
  const flags = restore ? connection?.Flags ?? flatFlags : manual;
  // Legacy flat-only journals never recorded or changed the user's WPAD preference.
  const preserveAutoDetect = restore && !connection && auto === undefined;
  const source = restore && connection ? connection : flat;
  const bypass = source.ProxyOverride ?? '';
  return {
    flags, preserveAutoDetect, flat, server: source.ProxyServer ?? '', pac: source.AutoConfigURL ?? '',
    // A legacy backup may contain bare IPv6. Leave the flat registry value untouched.
    bypass: restore ? bypass.split(';').map(bracketBypassIPv6).join(';') : bypass,
  };
}

export function writeProxyScript(values: ProxyValues, restore = false): string {
  const { flags, preserveAutoDetect, flat, server, bypass, pac } = prepareSettings(values, restore);
  const winFlags = preserveAutoDetect ? `(${flags} -bor ([PrismWinInet]::Read().Flags -band 8))` : flags;
  const apply = `[PrismWinInet]::Apply(${winFlags}, ${[server, bypass, pac].map(psString).join(', ')})`;
  const changes: string[] = [];
  for (const name of names) {
    const value = flat[name];
    const key = quote(name);
    if (value === undefined) {
      changes.push(`$key.DeleteValue(${key}, $false)`);
    } else if (typeof value === 'number') {
      changes.push(`$key.SetValue(${key}, ${value}, 'DWord')`);
    } else {
      const encoded = Buffer.from(value).toString('base64');
      changes.push(`$key.SetValue(${key}, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')), 'String')`);
    }
  }
  // Option 75 may rewrite the flat keys. Restore their exact presence and values afterwards.
  return [winInetInterop, openKey(true), 'try {', apply,
    ...changes, '} finally { $key.Dispose() }', notify].join('\n');
}

export function buildNativeApplyPayload(values: ProxyValues, restore: boolean): string {
  const { flags, preserveAutoDetect, flat, server, bypass, pac } = prepareSettings(values, restore);
  const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');
  const fields = [`flags=${flags}`];
  if (preserveAutoDetect) fields.push('preserveAutoDetect=1');
  fields.push(`connServer=${encode(server)}`, `connBypass=${encode(bypass)}`, `connPac=${encode(pac)}`);
  for (const name of ['ProxyEnable', ...strings] as const) {
    const value = flat[name];
    const command = value === undefined ? 'del' : `set:${typeof value === 'number' ? value : encode(value)}`;
    fields.push(`flat.${name}=${command}`);
  }
  return fields.join('\n');
}

export function resolveWinInetHelperPath(): string | undefined {
  const file = 'prismflow-wininet.exe';
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  // Avoid resolving a relative path against the caller's working directory outside Electron.
  return [
    ...(resources ? [join(resources, 'bin', file)] : []),
    join(__dirname, 'bin', file),
    resolve(__dirname, '../dist/bin', file),
  ].find(existsSync);
}

export async function runWinInetHelper(
  helperPath: string, command: 'read' | 'apply' | 'is-admin' | 'layout' | 'default-interface', stdin = '',
): Promise<string> {
  const task = promisify(execFile)(helperPath, [command], { windowsHide: true, timeout: 15_000 });
  // Keep private settings off argv. execFile reports errors if the helper exits early.
  task.child.stdin?.on('error', () => {}).end(stdin);
  return (await task).stdout;
}

export class WindowsSystemProxy {
  private backup?: ProxyValues;
  private readonly journal: string;
  private pending = Promise.resolve();

  private readonly usesCustomExecute: boolean;
  private readonly execute: Command;

  constructor(userData: string, execute?: Command) {
    this.usesCustomExecute = execute !== undefined;
    this.execute = execute ?? runPowerShell;
    this.journal = join(userData, 'system-proxy-recovery.json');
  }

  private helperPath(): string | undefined {
    return !this.usesCustomExecute && process.platform === 'win32' ? resolveWinInetHelperPath() : undefined;
  }

  private prepareApply(values: ProxyValues, restore = false): () => Promise<string> {
    const helper = this.helperPath();
    if (helper) {
      const payload = buildNativeApplyPayload(values, restore);
      return () => runWinInetHelper(helper, 'apply', payload);
    }
    const script = writeProxyScript(values, restore);
    return () => this.execute(script);
  }

  private async snapshot(): Promise<ProxyValues> {
    const helper = this.helperPath();
    return parseBackup(await (helper ? runWinInetHelper(helper, 'read') : this.execute(readProxyScript)));
  }

  // An unexpected exit must be able to restore immediately, even during a long
  // desktop operation, but never overtake an in-flight proxy write.
  private enqueue(work: () => Promise<void>): Promise<void> {
    const result = this.pending.then(work);
    this.pending = result.catch(() => {});
    return result;
  }

  set(mode: SystemProxyMode, host: string, port: number, bypass: readonly string[] = DEFAULT_SYSTEM_PROXY_BYPASS): Promise<void> {
    if (mode === 'keep') return this.restore();
    return this.enqueue(() => this.change(mode, host, port, bypass));
  }

  private async change(mode: SystemProxyMode, host: string, port: number, bypass: readonly string[]): Promise<void> {
    if (mode !== 'clear' && mode !== 'set') throw new Error('Invalid system proxy mode');
    if (mode === 'set' && (!/^[\w.:[\]-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error('Invalid system proxy address');
    }
    const server = host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
    const apply = this.prepareApply(mode === 'set'
      ? { ProxyServer: server, ProxyOverride: formatBypass(bypass), ProxyEnable: 1 }
      : { ProxyEnable: 0 });
    if (!this.backup) {
      const backup = await this.readBackup() ?? await this.snapshot();
      prepareSettings(backup, true);
      await writeAtomic(this.journal, JSON.stringify(backup));
      this.backup = backup;
    }
    try {
      await apply();
    } catch (error) {
      await this.restoreBackup();
      throw error;
    }
  }

  restore(): Promise<void> {
    return this.enqueue(() => this.restoreBackup());
  }

  private async restoreBackup(): Promise<void> {
    const backup = this.backup ?? await this.readBackup();
    if (backup === undefined) return;
    const apply = this.prepareApply(backup, true);
    try {
      await apply();
    } catch (error) {
      // On disconnect or a crash the listener may already be gone. Retry an
      // active session's restore once inside the same queue slot, before reconnect.
      if (!this.backup) throw error;
      await apply();
    }
    await rm(this.journal, { force: true });
    this.backup = undefined;
  }

  async checkAdminPrivileges(): Promise<boolean> {
    const helper = this.helperPath();
    const result = await (helper ? runWinInetHelper(helper, 'is-admin') : this.execute(adminScript));
    return /^true$/i.test(result.trim());
  }

  private async readBackup(): Promise<ProxyValues | undefined> {
    try {
      return parseBackup(await readFile(this.journal, 'utf8'));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }
}
