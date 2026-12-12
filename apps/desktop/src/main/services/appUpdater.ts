import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DEFAULT_UPDATE_REPO, parseSha256Sums, selectAppUpdateAsset,
  type AppUpdateInstallResult, type UpdateProgressEvent,
} from '@prismflow/core';
import { desktopFetch, type DesktopFetch } from './networkClient';
import { checkAppUpdate } from './updateChecker';
import { psString, runPowerShell, windowsShell } from './windowsShell';

export type WindowsInstallMode = 'nsis' | 'portable';

export function detectWindowsInstallMode(execPath: string): WindowsInstallMode {
  const dir = dirname(execPath);
  return existsSync(join(dir, 'Uninstall PrismFlow.exe')) ? 'nsis' : 'portable';
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

export function buildWindowsUpdateLauncher(powershellPath: string, scriptPath: string, cwd: string): string {
  return [
    `$ps = ${psString(powershellPath)}`,
    `$scriptPath = ${psString(scriptPath)}`,
    `$workCwd = ${psString(cwd)}`,
    `$argList = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '"'`,
    // A successful Start-Process does not mean PowerShell actually loaded the script.
    '$updater = Start-Process -FilePath $ps -ArgumentList $argList -WorkingDirectory $workCwd -WindowStyle Hidden -PassThru -ErrorAction Stop',
    'for ($i = 0; $i -lt 150; $i++) {',
    '  $exited = $updater.WaitForExit(100)',
    '  if ([IO.File]::Exists($scriptPath + ".ready")) { return }',
    '  if ($exited) { throw ("Updater failed to start, exit code " + $updater.ExitCode) }',
    '}',
    'throw "Updater startup timed out"',
  ].join('\n');
}

export function buildWindowsUpdateScript(options: {
  mode: WindowsInstallMode;
  pid: number;
  artifactPath: string;
  execPath: string;
  workDir: string;
}): string {
  const appDir = win32.dirname(options.execPath);
  const processName = win32.basename(options.execPath, win32.extname(options.execPath)) || 'PrismFlow';
  const common = [
    '$ErrorActionPreference = "Stop"',
    `$pidToWait = ${Math.max(1, Math.floor(options.pid))}`,
    `$processName = ${psString(processName)}`,
    `$artifact = ${psString(options.artifactPath)}`,
    `$execPath = ${psString(options.execPath)}`,
    `$appDir = ${psString(appDir)}`,
    `$workDir = ${psString(options.workDir)}`,
    '$logPath = Join-Path ([IO.Path]::GetTempPath()) "prismflow-updater.log"',
    'function Write-UpdateLog([string]$msg) {',
    '  try { Add-Content -LiteralPath $logPath -Value ("[" + (Get-Date -Format "o") + "] " + $msg) -Encoding UTF8 } catch {}',
    '}',
    '$keepBackup = $false',
    'try {',
    `  Write-UpdateLog "Updater started (mode=${options.mode}, pid=$pidToWait)"`,
    '  [IO.File]::WriteAllText(($PSCommandPath + ".ready"), "ready")',
    '  for ($i = 0; $i -lt 240; $i++) {',
    '    $main = Get-Process -Id $pidToWait -ErrorAction SilentlyContinue',
    '    $others = @(Get-Process -Name $processName -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $execPath })',
    '    if (-not $main -and $others.Count -eq 0) { break }',
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '  if ($main -or $others.Count -ne 0) { throw "Previous PrismFlow process did not exit in time" }',
    '  Start-Sleep -Milliseconds 500',
  ];
  const install = options.mode === 'nsis' ? [
    '  Write-UpdateLog ("Launching NSIS installer: " + $artifact)',
    '  $proc = Start-Process -FilePath $artifact -ArgumentList "/S --updated" -Wait -PassThru',
    '  if ($proc.ExitCode -ne 0) { throw ("NSIS installer exited with code " + $proc.ExitCode) }',
    '  Start-Sleep -Milliseconds 500',
  ] : [
    '  $backupDir = Join-Path $workDir "backup"',
    '  $extractDir = Join-Path $workDir "extracted"',
    '  Expand-Archive -LiteralPath $artifact -DestinationPath $extractDir -Force',
    '  $exe = Get-ChildItem -LiteralPath $extractDir -Recurse -Filter "PrismFlow.exe" -File | Select-Object -First 1',
    '  if (-not $exe) { throw "PrismFlow.exe is missing from the portable archive" }',
    '  [IO.Directory]::CreateDirectory($backupDir) | Out-Null',
    '  $entries = @(Get-ChildItem -LiteralPath $exe.DirectoryName -Force)',
    '  foreach ($entry in $entries) {',
    '    $existing = Join-Path $appDir $entry.Name',
    '    if (Test-Path -LiteralPath $existing) {',
    '      Copy-Item -LiteralPath $existing -Destination $backupDir -Recurse -Force',
    '    }',
    '  }',
    '  try {',
    '    foreach ($entry in $entries) {',
    '      Copy-Item -LiteralPath $entry.FullName -Destination $appDir -Recurse -Force',
    '    }',
    '  } catch {',
    '    Write-UpdateLog ("Portable copy failed, rolling back: " + $_.Exception.Message)',
    '    $keepBackup = $true',
    '    foreach ($saved in @(Get-ChildItem -LiteralPath $backupDir -Force)) {',
    '      Copy-Item -LiteralPath $saved.FullName -Destination $appDir -Recurse -Force',
    '    }',
    '    $keepBackup = $false',
    '    throw',
    '  }',
  ];
  return [
    ...common,
    ...install,
    '  if (-not (Test-Path -LiteralPath $execPath -PathType Leaf)) { throw "Updated executable is missing" }',
    '  Write-UpdateLog ("Relaunching: " + $execPath)',
    '  Start-Process -FilePath $execPath -WorkingDirectory $appDir',
    '} catch {',
    '  Write-UpdateLog ("ERROR: " + $_.Exception.Message)',
    '  throw',
    '} finally {',
    '  Start-Sleep -Seconds 2',
    '  if ($keepBackup) { Write-UpdateLog ("Rollback incomplete. Backup retained at " + $backupDir) }',
    '  else { Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '}',
    '',
  ].join('\r\n');
}

export async function downloadAndInstallAppUpdate(options: {
  currentVersion: string;
  repo?: string;
  arch: string;
  execPath: string;
  isPackaged: boolean;
  pid?: number;
  signal?: AbortSignal;
  fetcher?: DesktopFetch;
  onProgress?: (event: UpdateProgressEvent) => void;
  scheduleQuit?: () => void;
}): Promise<AppUpdateInstallResult> {
  if (process.platform !== 'win32') {
    throw new Error('In-app self-update is supported on Windows');
  }
  if (!options.isPackaged) {
    throw new Error('In-app update requires an installed PrismFlow build');
  }

  const fetcher = options.fetcher ?? desktopFetch;
  const repo = options.repo?.trim() || DEFAULT_UPDATE_REPO;
  const emit = (event: Omit<UpdateProgressEvent, 'target'>) => options.onProgress?.({ target: 'app', ...event });

  emit({ stage: 'checking' });
  const release = await checkAppUpdate(options.currentVersion, repo, options.signal, fetcher);
  if (!release.hasUpdate) {
    emit({ stage: 'done', message: release.currentVersion });
    return { started: false, version: release.currentVersion, action: 'up_to_date' };
  }

  const mode = detectWindowsInstallMode(options.execPath);
  const asset = selectAppUpdateAsset(release.assets, { platform: 'windows', arch: options.arch, installMode: mode });
  if (!asset) {
    throw new Error(`No Windows ${mode === 'nsis' ? 'installer (.exe)' : 'archive (.zip)'} asset in release v${release.latestVersion}`);
  }

  const workDir = await mkdtemp(join(tmpdir(), 'prismflow-update-'));
  let handedOff = false;
  try {
    const checksumAsset = release.assets.find(({ name }) => name === 'SHA256SUMS.txt');
    if (!checksumAsset) {
      throw new Error('Release is missing SHA256SUMS.txt for SHA-256 verification');
    }
    // Release metadata must never control the local destination path.
    const artifactPath = join(workDir, mode === 'nsis' ? 'installer.exe' : 'update.zip');
    const headers = { 'User-Agent': `PrismFlow/${options.currentVersion}` };
    const downloadSignal = AbortSignal.any([
      AbortSignal.timeout(300_000),
      ...(options.signal ? [options.signal] : []),
    ]);
    emit({ stage: 'downloading', receivedBytes: 0, totalBytes: asset.size, bytesPerSecond: 0 });
    const response = await fetcher(asset.downloadUrl, { headers, signal: downloadSignal, httpsOnly: true });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Update download returned HTTP ${response.status}`);
    }

    const totalBytes = Number(response.headers.get('content-length') ?? asset.size) || asset.size;
    let receivedBytes = 0;
    const startedAt = Date.now();
    let lastEmit = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        const now = Date.now();
        if (now - lastEmit >= 200 || receivedBytes >= totalBytes) {
          lastEmit = now;
          const elapsed = Math.max(0.1, (now - startedAt) / 1000);
          emit({
            stage: 'downloading',
            receivedBytes,
            totalBytes,
            bytesPerSecond: Math.round(receivedBytes / elapsed),
          });
        }
        callback(null, chunk);
      },
    });
    await pipeline(Readable.from(response.body), meter, createWriteStream(artifactPath), { signal: downloadSignal });

    emit({ stage: 'verifying', receivedBytes, totalBytes });
    const sumResponse = await fetcher(checksumAsset.downloadUrl, {
      headers,
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]),
      httpsOnly: true,
    });
    if (!sumResponse.ok) {
      await sumResponse.body?.cancel();
      throw new Error(`Could not fetch SHA256SUMS.txt (HTTP ${sumResponse.status})`);
    }
    const expected = parseSha256Sums(await sumResponse.text()).get(asset.name);
    if (!expected) {
      throw new Error(`SHA256SUMS.txt is missing an entry for ${asset.name}`);
    }
    const actual = await sha256File(artifactPath);
    if (actual !== expected) {
      throw new Error('Downloaded update failed SHA-256 verification');
    }

    emit({ stage: 'installing', receivedBytes, totalBytes });
    const scriptPath = join(workDir, 'apply-update.ps1');
    const script = buildWindowsUpdateScript({
      mode,
      pid: options.pid ?? process.pid,
      artifactPath,
      execPath: options.execPath,
      workDir,
    });
    await writeFile(scriptPath, '\uFEFF' + script, 'utf8');

    const shell = windowsShell();
    options.signal?.throwIfAborted();
    try {
      await runPowerShell(buildWindowsUpdateLauncher(shell.executable, scriptPath, shell.cwd));
    } catch (error) {
      throw new Error('PowerShell could not start the Windows updater', { cause: error });
    }
    handedOff = true;

    emit({ stage: 'restarting', receivedBytes, totalBytes, message: release.latestVersion });
    options.scheduleQuit?.();
    return { started: true, version: release.latestVersion, action: 'restarting' };
  } catch (error) {
    emit({ stage: 'error', message: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    if (!handedOff) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
