import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { compareSemver, type CoreUpdateCheckResult } from '@prismflow/core';
import { desktopFetch, type DesktopFetch } from './networkClient';
import { runPowerShell } from './windowsShell';

interface Asset {
  name: string;
  browser_download_url: string;
}

export function selectWindowsAsset(assets: Asset[], arch: string): Asset {
  const target = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
  if (!target) throw new Error(`Unsupported Windows architecture: ${arch}`);
  const asset = assets.find(({ name }) => name.startsWith('sing-box-') && name.endsWith(`-windows-${target}.zip`));
  if (!asset) throw new Error(`No sing-box Windows ${target} archive in this release`);
  return asset;
}

export async function checkCoreUpdate(
  currentVersion: string | null,
  signal?: AbortSignal,
  fetcher: DesktopFetch = desktopFetch,
): Promise<CoreUpdateCheckResult> {
  const response = await fetcher('https://api.github.com/repos/SagerNet/sing-box/releases/latest', {
    headers: { 'User-Agent': 'PrismFlow/0.1.14', Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`GitHub Releases returned HTTP ${response.status}`);
  }
  const data = await response.json() as { tag_name?: unknown };
  if (typeof data?.tag_name !== 'string' || !/^v?\d+\.\d+\.\d+/.test(data.tag_name)) {
    throw new Error('Invalid sing-box release metadata');
  }
  const latestVersion = data.tag_name.replace(/^v/, '');
  let hasUpdate = true;
  if (currentVersion) {
    try {
      hasUpdate = compareSemver(latestVersion, currentVersion.replace(/^v/, '')) > 0;
    } catch {
      hasUpdate = latestVersion !== currentVersion.replace(/^v/, '');
    }
  }
  return { currentVersion, latestVersion, hasUpdate };
}

export async function downloadCore(
  executable: string, version?: string, onProgress?: (received: number, total: number, bytesPerSecond: number) => void,
  signal?: AbortSignal, fetcher: DesktopFetch = desktopFetch, beforeReplace?: () => Promise<void>,
  afterReplace?: () => Promise<void>,
): Promise<void> {
  if (process.platform !== 'win32') throw new Error('Core download is supported on Windows');
  if (version && !/^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new Error('Invalid sing-box version');
  const endpoint = version ? `tags/v${version.replace(/^v/, '')}` : 'latest';
  const headers = { 'User-Agent': 'PrismFlow/0.1.14' };
  const response = await fetcher(`https://api.github.com/repos/SagerNet/sing-box/releases/${endpoint}`, {
    headers, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`GitHub Releases returned HTTP ${response.status}`);
  }
  const { assets } = await response.json() as { assets: Asset[] };
  const asset = selectWindowsAsset(assets, process.arch);
  const url = new URL(asset.browser_download_url);
  if (url.origin !== 'https://github.com' || !url.pathname.startsWith('/SagerNet/sing-box/releases/download/')) {
    throw new Error('Unexpected sing-box release download source');
  }
  const bin = dirname(executable);
  await mkdir(bin, { recursive: true });
  const temporary = await mkdtemp(join(bin, 'download-'));
  try {
    const archive = join(temporary, 'core.zip');
    const extracted = join(temporary, 'extracted');
    const downloadSignal = AbortSignal.any([AbortSignal.timeout(180_000), ...(signal ? [signal] : [])]);
    const download = await fetcher(url, { headers, signal: downloadSignal, httpsOnly: true });
    if (!download.ok || !download.body) {
      await download.body?.cancel();
      throw new Error(`Core download returned HTTP ${download.status}`);
    }
    let received = 0;
    const total = Number(download.headers.get('content-length') ?? 0);
    const startedAt = Date.now();
    const progress = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        const elapsed = Math.max(0.1, (Date.now() - startedAt) / 1000);
        onProgress?.(received, total, Math.round(received / elapsed));
        callback(null, chunk);
      },
    });
    await pipeline(Readable.from(download.body), progress, createWriteStream(archive), { signal: downloadSignal });
    const literal = (path: string) =>
      `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(path).toString('base64')}'))`;
    await runPowerShell(`Expand-Archive -LiteralPath (${literal(archive)}) -DestinationPath (${literal(extracted)})`);
    const contents = await readdir(extracted, { recursive: true, withFileTypes: true });
    const binary = contents.find((item) => item.isFile() && item.name.toLowerCase() === 'sing-box.exe');
    if (!binary) throw new Error('sing-box.exe is missing from the archive');
    signal?.throwIfAborted();
    await beforeReplace?.();
    const candidate = join(binary.parentPath, binary.name);
    const backup = `${executable}.bak`;
    let backedUp = false;
    await rm(backup, { force: true }).catch(() => {});
    if (existsSync(executable)) {
      await rename(executable, backup);
      backedUp = true;
    }
    try {
      await rename(candidate, executable);
      await afterReplace?.();
      if (backedUp) await rm(backup, { force: true }).catch(() => {});
    } catch (error) {
      if (backedUp && existsSync(backup)) {
        await rm(executable, { force: true }).catch(() => {});
        await rename(backup, executable).catch(() => {});
      }
      throw error;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
