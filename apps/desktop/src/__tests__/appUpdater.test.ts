import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import {
  buildWindowsUpdateLauncher, buildWindowsUpdateScript, detectWindowsInstallMode, downloadAndInstallAppUpdate, sha256File,
} from '../main/services/appUpdater';
import { psString, runPowerShell, windowsShell } from '../main/services/windowsShell';

async function withWin32Platform<T>(work: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    return await work();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
}

describe('appUpdater', () => {
  it('detects NSIS vs portable Windows installations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pf-mode-'));
    try {
      const exe = join(dir, 'PrismFlow.exe');
      expect(detectWindowsInstallMode(exe)).toBe('portable');
      await writeFile(join(dir, 'Uninstall PrismFlow.exe'), '');
      expect(detectWindowsInstallMode(exe)).toBe('nsis');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('builds safe NSIS silent-upgrade and portable-swap restart scripts', async () => {
    const nsis = buildWindowsUpdateScript({
      mode: 'nsis', pid: 4242, artifactPath: 'C:\\Temp\\PrismFlow-0.1.7-x64.exe',
      execPath: 'D:\\Apps\\PrismFlow\\PrismFlow.exe', workDir: 'C:\\Temp\\work',
    });
    expect(nsis).toContain('$pidToWait = 4242');
    expect(nsis).toContain('ArgumentList "/S --updated"');
    expect(nsis).toContain('if ($proc.ExitCode -ne 0) { throw');
    expect(nsis).toContain('if ($main -or $others.Count -ne 0)');
    expect(nsis).toContain('$PSCommandPath + ".ready"');
    expect(nsis).toContain('Start-Process -FilePath $execPath');
    expect(nsis).toContain('prismflow-updater.log');

    const portable = buildWindowsUpdateScript({
      mode: 'portable', pid: 5555, artifactPath: 'C:\\Temp\\[v1]\\PrismFlow-0.1.7-x64.zip',
      execPath: 'D:\\Portable [Test]\\PrismFlow\\PrismFlow.exe', workDir: 'C:\\Temp\\work [1]',
    });
    expect(portable).toContain('Previous PrismFlow process did not exit in time');
    expect(portable).toContain('Expand-Archive -LiteralPath');
    expect(portable).toContain('Copy-Item -LiteralPath $entry.FullName');
    expect(portable).not.toContain('Copy-Item -Path ');
    expect(portable).toContain('$backupDir');
    expect(portable).toContain('Rollback incomplete');
    expect(portable).toContain('if (-not $exe) { throw');
    expect(portable).toContain('Start-Process -FilePath $execPath');
    if (process.platform === 'win32') {
      for (const script of [nsis, portable]) {
        await runPowerShell(`[scriptblock]::Create(${psString(script)}) | Out-Null`);
      }
    }
  });

  it('launches a detached hidden PowerShell updater script that actually executes on Windows', async () => {
    const shell = windowsShell();
    const launcher = buildWindowsUpdateLauncher(shell.executable, 'C:\\Temp\\dir [1]\\apply-update.ps1', shell.cwd);
    expect(launcher).toContain('Start-Process -FilePath $ps -ArgumentList $argList -WorkingDirectory $workCwd -WindowStyle Hidden');
    if (process.platform !== 'win32') return;

    const dir = await mkdtemp(join(tmpdir(), "pf-launch 用户's [1] "));
    try {
      const scriptPath = join(dir, 'apply-update.ps1');
      const markerPath = join(dir, 'ran.txt');
      await writeFile(scriptPath, [
        '\uFEFF[IO.File]::WriteAllText(($PSCommandPath + ".ready"), "ready")',
        'Start-Sleep -Milliseconds 300',
        `Set-Content -LiteralPath ${psString(markerPath)} -Value 'LAUNCHED_OK' -Encoding UTF8`,
      ].join('\r\n'), 'utf8');
      await runPowerShell(buildWindowsUpdateLauncher(shell.executable, scriptPath, shell.cwd));
      expect(existsSync(scriptPath + '.ready')).toBe(true);
      const deadline = Date.now() + 8_000;
      while (!existsSync(markerPath) && Date.now() < deadline) {
        await sleep(100);
      }
      expect(existsSync(markerPath)).toBe(true);
      expect((await readFile(markerPath, 'utf8')).trim()).toBe('LAUNCHED_OK');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects a worker that exits before it is ready to take over the update', async () => {
    const shell = windowsShell();
    const dir = await mkdtemp(join(tmpdir(), 'pf-launch-failure-'));
    try {
      const scriptPath = join(dir, 'apply-update.ps1');
      const launcher = buildWindowsUpdateLauncher(shell.executable, scriptPath, shell.cwd);
      expect(launcher).toContain('Updater failed to start');
      if (process.platform === 'win32') {
        await writeFile(scriptPath, 'exit 42\r\n', 'utf8');
        await expect(runPowerShell(launcher)).rejects.toThrow(/Updater failed to start/);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects releases missing SHA256SUMS.txt before downloading the package', async () => withWin32Platform(async () => {
    const repo = 'example/prismflow-test';
    const prefix = `https://github.com/${repo}/releases/`;
    await expect(downloadAndInstallAppUpdate({
      currentVersion: '0.1.4', repo, arch: 'x64',
      execPath: join(tmpdir(), 'pf-example', 'PrismFlow.exe'), isPackaged: true,
      fetcher: async (input) => {
        if (!String(input).endsWith('/releases/latest')) throw new Error('Unexpected artifact download');
        return Response.json({
          tag_name: 'v0.2.0',
          html_url: prefix + 'tag/v0.2.0',
          assets: [{ name: 'PrismFlow-x64.zip', size: 1024, browser_download_url: prefix + 'download/v0.2.0/PrismFlow-x64.zip' }],
        });
      },
    })).rejects.toThrow(/missing SHA256SUMS/);
  }));

  it('rejects releases missing the target asset checksum entry', async () => withWin32Platform(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pf-sha-missing-'));
    try {
      const data = Buffer.from('prismflow-update-fixture');
      const repo = 'example/prismflow-test';
      const prefix = `https://github.com/${repo}/releases/`;
      const missingEntryFetcher = async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/releases/latest')) {
          return new Response(JSON.stringify({
            tag_name: 'v0.2.0',
            html_url: prefix + 'tag/v0.2.0',
            assets: [
              { name: 'PrismFlow-0.2.0-x64.zip', size: data.length, browser_download_url: prefix + 'download/v0.2.0/PrismFlow-0.2.0-x64.zip' },
              { name: 'SHA256SUMS.txt', size: 90, browser_download_url: prefix + 'download/v0.2.0/SHA256SUMS.txt' },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${'a'.repeat(64)}  ./OtherFile.zip\n`, { status: 200 });
        }
        return new Response(data, { status: 200, headers: { 'content-length': String(data.length) } });
      };
      await expect(downloadAndInstallAppUpdate({
        currentVersion: '0.1.4', repo, arch: 'x64',
        execPath: join(dir, 'PrismFlow.exe'), isPackaged: true, fetcher: missingEntryFetcher,
      })).rejects.toThrow(/missing an entry/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));

  it('computes SHA-256 and rejects tampered update downloads before launching installer', async () => withWin32Platform(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pf-sha-'));
    try {
      const sample = join(dir, 'payload.bin');
      const data = Buffer.from('prismflow-update-fixture');
      await writeFile(sample, data);
      expect(await sha256File(sample)).toBe(createHash('sha256').update(data).digest('hex'));

      const repo = 'example/prismflow-test';
      const prefix = `https://github.com/${repo}/releases/`;
      const fetcher = async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/releases/latest')) {
          return new Response(JSON.stringify({
            tag_name: 'v0.2.0',
            html_url: prefix + 'tag/v0.2.0',
            assets: [
              { name: 'PrismFlow-0.2.0-x64.zip', size: data.length, browser_download_url: prefix + 'download/v0.2.0/PrismFlow-0.2.0-x64.zip' },
              { name: 'SHA256SUMS.txt', size: 90, browser_download_url: prefix + 'download/v0.2.0/SHA256SUMS.txt' },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${'0'.repeat(64)}  ./PrismFlow-0.2.0-x64.zip\n`, { status: 200 });
        }
        return new Response(data, { status: 200, headers: { 'content-length': String(data.length) } });
      };

      await expect(downloadAndInstallAppUpdate({
        currentVersion: '0.1.4',
        repo,
        arch: 'x64',
        execPath: join(dir, 'PrismFlow.exe'),
        isPackaged: true,
        fetcher,
      })).rejects.toThrow(/SHA-256/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));
});
