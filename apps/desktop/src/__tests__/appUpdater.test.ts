import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildWindowsUpdateScript, detectWindowsInstallMode, downloadAndInstallAppUpdate, sha256File } from '../main/services/appUpdater';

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

  it('builds safe NSIS silent-upgrade and portable-swap restart scripts', () => {
    const nsis = buildWindowsUpdateScript({
      mode: 'nsis', pid: 4242, artifactPath: 'C:\\Temp\\PrismFlow-0.1.5-x64.exe',
      execPath: 'D:\\Apps\\PrismFlow\\PrismFlow.exe', workDir: 'C:\\Temp\\work',
    });
    expect(nsis).toContain('$pidToWait = 4242');
    expect(nsis).toContain('ArgumentList "/S"');
    expect(nsis).toContain('Start-Process -FilePath $execPath');

    const portable = buildWindowsUpdateScript({
      mode: 'portable', pid: 5555, artifactPath: 'C:\\Temp\\[v1]\\PrismFlow-0.1.5-x64.zip',
      execPath: 'D:\\Portable [Test]\\PrismFlow\\PrismFlow.exe', workDir: 'C:\\Temp\\work [1]',
    });
    expect(portable).toContain('Previous PrismFlow process did not exit in time');
    expect(portable).toContain('Expand-Archive -LiteralPath');
    expect(portable).toContain('Copy-Item -LiteralPath $entry.FullName');
    expect(portable).not.toContain('Copy-Item -Path ');
    expect(portable).toContain('$backupDir');
    expect(portable).toContain('Start-Process -FilePath $execPath');
  });

  it('rejects releases missing SHA256SUMS.txt or missing the target asset checksum entry', async () => withWin32Platform(async () => {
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
