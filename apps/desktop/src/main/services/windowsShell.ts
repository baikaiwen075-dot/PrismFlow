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
  // WinINet interop plus a long bypass list can exceed the Windows command-line
  // limit. Keep the entire script (including private proxy values) off argv.
  const bootstrap = "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
    "& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))))";
  const { executable, cwd } = windowsShell();
  const task = promisify(execFile)(executable,
    ['-NoProfile', '-NonInteractive', '-Command', bootstrap], { cwd, windowsHide: true, timeout: 60_000 });
  // If PowerShell exits early, execFile reports its error and stderr.
  task.child.stdin?.on('error', () => {}).end(Buffer.from(script, 'utf8').toString('base64'));
  const { stdout } = await task;
  return stdout;
}
