import type { AppSettings, ReleaseAssetInfo, UpdateCheckResult } from '../types.js';

const versionPattern = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const numeric = /^[0-9]+$/;

function parseVersion(version: string) {
  const match = versionPattern.exec(version);
  const prerelease = match?.[4]?.split('.');
  if (!match || match[0] !== version || prerelease?.some((part) => numeric.test(part) && /^0[0-9]/.test(part))) {
    throw new Error('Invalid semantic version');
  }
  return { numbers: match.slice(1, 4), prerelease };
}

function compareText(a: string, b: string): number {
  return a === b ? 0 : a > b ? 1 : -1;
}

function compareNumbers(a: string, b: string): number {
  return Math.sign(a.length - b.length) || compareText(a, b);
}

export function compareSemver(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < left.numbers.length; i++) {
    const result = compareNumbers(left.numbers[i], right.numbers[i]);
    if (result) return result;
  }
  if (!left.prerelease || !right.prerelease) {
    return Number(!left.prerelease) - Number(!right.prerelease);
  }
  for (let i = 0; i < Math.min(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    const xIsNumber = numeric.test(x);
    const yIsNumber = numeric.test(y);
    const result = xIsNumber && yIsNumber ? compareNumbers(x, y)
      : Number(yIsNumber) - Number(xIsNumber) || compareText(x, y);
    if (result) return result;
  }
  return Math.sign(left.prerelease.length - right.prerelease.length);
}

export function isValidGithubRepo(repo: unknown): repo is string {
  return typeof repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.exec(repo)?.[0] === repo &&
    !repo.split('/').some((part) => part === '.' || part === '..');
}

export function isValidHttpsUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !/^https:\/\/[^/?#]+/.test(url) ||
    /[\s\x00-\x1f\x7f\\]|%(?![0-9a-f]{2})/iu.test(url)) {
    return false;
  }
  try {
    const parsed = new URL(url);
    const authority = url.slice(8).split(/[/?#]/, 1)[0];
    return parsed.protocol === 'https:' && !!parsed.hostname && !authority.includes('@');
  } catch {
    return false;
  }
}

export function isValidRuleSetUrl(url: unknown): url is string {
  if (!isValidHttpsUrl(url) || url.includes('#')) return false;
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.srs');
  } catch {
    return false;
  }
}

export function geoRuleSetKey(pathname: string): string | undefined {
  const match = /(?:\/(geosite|geoip)-|\/geo\/(geosite|geoip)\/)([^/]+)\.srs$/i.exec(pathname);
  return match ? `${match[1] ?? match[2]}-${match[3]}`.toLowerCase() : undefined;
}

export function resolveRuleSetSourceUrl(url: string, source: AppSettings['ruleSetSource']): string {
  if (source !== 'metacubex' && source !== 'jsdelivr') return url;
  const match = /^https:\/\/raw\.githubusercontent\.com\/SagerNet\/sing-(geosite|geoip)\/rule-set\/\1-([^/?#]+)\.srs(\?[^#]*)?$/.exec(url);
  if (!match) return url;
  const [, kind, category, query = ''] = match;
  return source === 'metacubex'
    ? `https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/${kind}/${category}.srs${query}`
    : `https://cdn.jsdelivr.net/gh/SagerNet/sing-${kind}@rule-set/${kind}-${category}.srs${query}`;
}

export function applyRuleSetMirror(url: string, mirrorPrefix?: string): string {
  if (!isValidHttpsUrl(url) || !isValidHttpsUrl(mirrorPrefix) || mirrorPrefix.includes('#')) return url;
  const separator = /[/=]$/.test(mirrorPrefix) ? '' : '/';
  const mirrored = mirrorPrefix + separator + url;
  return isValidHttpsUrl(mirrored) ? mirrored : url;
}

function isReleaseUrl(url: unknown, repo: string, suffix: string): url is string {
  if (!isValidHttpsUrl(url)) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com' || parsed.port) return false;
    const [owner, name] = repo.split('/');
    const parts = parsed.pathname.split('/');
    if (parts.length < 5) return false;
    if (parts[1].toLowerCase() !== owner.toLowerCase() || parts[2].toLowerCase() !== name.toLowerCase()) return false;
    const rest = '/' + parts.slice(3).join('/');
    if (!rest.startsWith(suffix)) return false;
    // Reject un-normalized or percent-encoded dot segments in the release path.
    const rawPath = url.slice(8).replace(/^[^/?#]*/, '').split(/[?#]/, 1)[0];
    return !rawPath.split('/').some((part) => {
      try {
        const decoded = decodeURIComponent(part);
        return decoded === '.' || decoded === '..';
      } catch {
        return true;
      }
    });
  } catch {
    return false;
  }
}

export function parseGithubRelease(json: unknown, currentVersion: string, repo: string): UpdateCheckResult {
  if (!isValidGithubRepo(repo)) throw new Error('Invalid GitHub repository');
  const release = json as Record<string, unknown> | null;
  if (typeof release?.tag_name !== 'string' || !isReleaseUrl(release.html_url, repo, '/releases/')) {
    throw new Error('Invalid GitHub release');
  }
  const latestVersion = release.tag_name.replace(/^v/, '');
  const hasUpdate = compareSemver(release.tag_name, currentVersion) > 0;
  return {
    currentVersion, latestVersion, hasUpdate,
    releaseUrl: release.html_url,
    releaseNotes: typeof release.body === 'string' ? release.body : '',
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    assets: (Array.isArray(release.assets) ? release.assets as unknown[] : []).flatMap((value) => {
      const asset = value as Record<string, unknown> | null;
      if (typeof asset?.name !== 'string' || typeof asset.size !== 'number' ||
        !Number.isSafeInteger(asset.size) || asset.size < 0 ||
        !isReleaseUrl(asset.browser_download_url, repo, '/releases/download/')) return [];
      return [{ name: asset.name, size: asset.size, downloadUrl: asset.browser_download_url }];
    }),
  };
}

export function selectAppUpdateAsset(
  assets: readonly ReleaseAssetInfo[],
  options: { platform: 'windows' | 'android'; arch?: string; installMode?: 'nsis' | 'portable' },
): ReleaseAssetInfo | undefined {
  if (options.platform === 'android') {
    const arch = options.arch?.trim().toLowerCase();
    const apks = assets.filter(({ name }) => /\.apk$/i.test(name) && !/debug|unsigned/i.test(name));
    return (arch ? apks.find(({ name }) => name.toLowerCase().endsWith(`-${arch}.apk`)) : undefined)
      ?? apks.find(({ name }) => name.toLowerCase() === 'prismflow-android.apk')
      ?? apks.find(({ name }) => !/arm64-v8a|armeabi-v7a|x86/i.test(name))
      ?? apks[0];
  }
  const arch = (options.arch || 'x64').toLowerCase();
  const ext = options.installMode === 'portable' ? '.zip' : '.exe';
  const candidates = assets.filter(({ name }) => name.toLowerCase().endsWith(ext));
  return candidates.find(({ name }) => name.toLowerCase().includes(`-${arch}${ext}`))
    ?? candidates.find(({ name }) => name.toLowerCase().includes(arch))
    ?? candidates[0];
}

export function parseSha256Sums(content: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (!match) continue;
    const filename = match[2].replace(/^\.\//, '').replace(/^.*[\\/]/, '');
    if (filename) sums.set(filename, match[1].toLowerCase());
  }
  return sums;
}
