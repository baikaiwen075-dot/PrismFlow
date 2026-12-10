import { isValidGithubRepo, parseGithubRelease, type UpdateCheckResult } from '@prismflow/core';

export async function checkAppUpdate(
  currentVersion: string, repo: string, signal?: AbortSignal,
): Promise<UpdateCheckResult> {
  if (!isValidGithubRepo(repo)) throw new Error('Invalid GitHub repository');
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { 'User-Agent': `PrismFlow/${currentVersion}`, Accept: 'application/vnd.github+json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`GitHub Releases returned HTTP ${response.status}`);
  }
  return parseGithubRelease(await response.json(), currentVersion, repo);
}
