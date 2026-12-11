import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

export function windowsShell(systemRoot = process.env.SystemRoot) {
  const root = systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? systemRoot : 'C:\\Windows';
  const cwd = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  return { executable: win32.join(cwd, 'powershell.exe'), cwd };
}

export function psString(value: string): string {
  return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, 'utf8').toString('base64')}')))`;
}

export async function runPowerShell(script: string): Promise<string> {
  const encoded = Buffer.from("$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n" + script, 'utf16le').toString('base64');
  const { executable, cwd } = windowsShell();
  const { stdout } = await promisify(execFile)(executable,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { cwd, windowsHide: true, timeout: 60_000 });
  return stdout;
}
