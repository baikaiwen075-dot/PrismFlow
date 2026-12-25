import { describe, expect, it } from 'vitest';
import {
  applyRuleSetMirror, compareSemver, isValidGithubRepo, isValidHttpsUrl, isValidRuleSetUrl, parseGithubRelease, parseSha256Sums,
  resolveRuleSetSourceUrl, selectAppUpdateAsset,
} from '../utils/semver.js';

describe('compareSemver', () => {
  it('orders numeric and prerelease components and ignores build metadata', () => {
    const ordered = ['1.2.0', '1.10.0-alpha', '1.10.0-alpha.1', '1.10.0-alpha.2', '1.10.0-alpha.10',
      '1.10.0-alpha.beta', '1.10.0-beta', '1.10.0-rc.1', '1.10.0', '9007199254740992.0.0', '9007199254740993.0.0'];
    for (let i = 1; i < ordered.length; i++) {
      expect(compareSemver(ordered[i - 1], ordered[i])).toBe(-1);
      expect(compareSemver(ordered[i], ordered[i - 1])).toBe(1);
    }
    expect(compareSemver('v1.2.3+windows', '1.2.3+android')).toBe(0);
  });

  it.each(['1.0', '1.0.0.0', '01.0.0', '1.0.0-01', '1.0.0-rc..1', '1.0.0+', '1.0.0\n', 'latest'])(
    'rejects invalid version %j', (version) => expect(() => compareSemver('1.0.0', version)).toThrow('Invalid semantic version'),
  );
});

describe('repository and HTTPS validation', () => {
  it('requires an owner/repo slug with ordinary path components', () => {
    expect(isValidGithubRepo('Example-Inc/prism_proxy.js')).toBe(true);
    for (const value of ['x/..', '../x', 'x/y/z', '/x/y', 'x/y\n', ' x/y', 'x/y?z', 'x/y%2f', null]) {
      expect(isValidGithubRepo(value)).toBe(false);
    }
  });

  it('rejects credentials, ambiguous authorities, unsafe schemes, and invalid ports', () => {
    expect(isValidHttpsUrl('https://example.com:8443/file.srs?version=1')).toBe(true);
    expect(isValidHttpsUrl('https://[2001:db8::1]/')).toBe(true);
    for (const value of ['http://example.com', 'file:///example', 'cmd:test', 'javascript:alert(1)', 'https:///example.com',
      'https://', 'https://./\\example.com', 'https://example.com:99999', 'https://example.com\n',
      'https://user:pass@example.com', 'https://@example.com', 'https://example.com/bad%path', ' https://example.com', 42]) {
      expect(isValidHttpsUrl(value)).toBe(false);
    }
  });

  it('validates strict .srs rule-set URLs without fragments', () => {
    expect(isValidRuleSetUrl('https://example.com/rules/geosite-ads.srs')).toBe(true);
    expect(isValidRuleSetUrl('https://example.com/rules/geosite-ads.SRS?v=2')).toBe(true);
    expect(isValidRuleSetUrl('https://example.com/rules/geosite-ads.json')).toBe(false);
    expect(isValidRuleSetUrl('https://example.com/rules/geosite-ads.srs#frag')).toBe(false);
    expect(isValidRuleSetUrl('http://example.com/rules/geosite-ads.srs')).toBe(false);
  });

  it('applies HTTPS mirror prefixes and ignores invalid ones', () => {
    const url = 'https://example.com/file.srs';
    expect(applyRuleSetMirror(url, 'https://example.net')).toBe('https://example.net/' + url);
    expect(applyRuleSetMirror(url, 'https://example.net/proxy/')).toBe('https://example.net/proxy/' + url);
    expect(applyRuleSetMirror(url, 'https://example.net/?url=')).toBe('https://example.net/?url=' + url);
    expect(applyRuleSetMirror(url, 'https://example.net/#fragment')).toBe(url);
    expect(applyRuleSetMirror(url, 'http://example.net/')).toBe(url);
    expect(applyRuleSetMirror(url)).toBe(url);
  });

  it('rewrites only SagerNet files on the designated branch and preserves query parameters', () => {
    const official = 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs?version=2';
    expect(resolveRuleSetSourceUrl(official, 'sagernet')).toBe(official);
    expect(resolveRuleSetSourceUrl(official, 'metacubex'))
      .toBe('https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/cn.srs?version=2');
    for (const custom of [official.replace('/SagerNet/', '/example/'), official.replace('/rule-set/', '/custom/'),
      'https://example.com/geosite-cn.srs', 'https://example.com/mirror/' + official]) {
      expect(resolveRuleSetSourceUrl(custom, 'jsdelivr')).toBe(custom);
    }
  });
});

describe('parseGithubRelease', () => {
  const repo = 'example/prismflow-test';
  const prefix = `https://github.com/${repo}/releases/`;
  const release = { tag_name: 'v1.2.4', html_url: prefix + 'tag/v1.2.4', body: 'Fixture notes',
    published_at: '2026-01-01T00:00:00Z' };

  it('extracts release metadata and only keeps valid repository assets', () => {
    const download = prefix + 'download/v1.2.4/example.zip';
    const assets = [
      { name: 'example.zip', size: 123, browser_download_url: download },
      { name: 'negative.zip', size: -1, browser_download_url: download },
      { name: 'extra.zip', size: 1, browser_download_url: 'https://example.com/extra.zip' },
      null,
    ];
    expect(parseGithubRelease({ ...release, assets }, 'v1.2.3', repo)).toEqual({
      currentVersion: 'v1.2.3', latestVersion: '1.2.4', hasUpdate: true, releaseUrl: release.html_url,
      releaseNotes: release.body, publishedAt: release.published_at,
      assets: [{ name: 'example.zip', size: 123, downloadUrl: download }],
    });
  });

  it('handles equal and older releases and nullable optional metadata', () => {
    const { tag_name, html_url } = release;
    expect(parseGithubRelease({ tag_name, html_url }, '1.2.4+local', repo)).toMatchObject({
      hasUpdate: false, releaseNotes: '', publishedAt: null, assets: [],
    });
    expect(parseGithubRelease(release, '1.3.0', repo).hasUpdate).toBe(false);
  });

  it('accepts case-insensitive GitHub owner/repo release URLs while rejecting dot traversal', () => {
    const mixedRelease = {
      ...release,
      html_url: 'https://github.com/Example/PrismFlow-Test/releases/tag/v1.2.4',
      assets: [{
        name: 'PrismFlow-1.2.4-x64.exe', size: 42,
        browser_download_url: 'https://github.com/Example/PrismFlow-Test/releases/download/v1.2.4/PrismFlow-1.2.4-x64.exe',
      }],
    };
    const parsed = parseGithubRelease(mixedRelease, '1.2.3', repo);
    expect(parsed.hasUpdate).toBe(true);
    expect(parsed.assets).toHaveLength(1);
    expect(() => parseGithubRelease({
      ...release,
      html_url: 'https://github.com/example/prismflow-test/releases/../../other/repo/releases/tag/v1.2.4',
    }, '1.2.3', repo)).toThrow('Invalid GitHub release');
  });

  it('rejects malformed releases and URLs outside the repository release path', () => {
    for (const html_url of [
      'https://github.com.evil.example/example/prismflow-test/releases/tag/v1.2.4',
      'https://github.com/example/prismflow-other/releases/tag/v1.2.4',
      'https://github.com/example/prismflow-test/releases.fake/tag/v1.2.4',
      prefix + '%2e%2e/issues',
      'http://github.com/example/prismflow-test/releases/tag/v1.2.4',
    ]) {
      expect(() => parseGithubRelease({ ...release, html_url }, '1.2.3', repo)).toThrow('Invalid GitHub release');
    }
    expect(() => parseGithubRelease(null, '1.2.3', repo)).toThrow('Invalid GitHub release');
    expect(() => parseGithubRelease({ ...release, tag_name: 'latest' }, '1.2.3', repo)).toThrow('Invalid semantic version');
    expect(() => parseGithubRelease(release, '1.2.3', 'example/..')).toThrow('Invalid GitHub repository');
  });
});

describe('selectAppUpdateAsset and parseSha256Sums', () => {
  const assets = [
    { name: 'PrismFlow-0.1.5-x64.exe', size: 100, downloadUrl: 'https://github.com/a/b/releases/download/v0.1.5/PrismFlow-0.1.5-x64.exe' },
    { name: 'PrismFlow-0.1.5-x64.zip', size: 100, downloadUrl: 'https://github.com/a/b/releases/download/v0.1.5/PrismFlow-0.1.5-x64.zip' },
    { name: 'PrismFlow-android.apk', size: 100, downloadUrl: 'https://github.com/a/b/releases/download/v0.1.5/PrismFlow-android.apk' },
    { name: 'PrismFlow-android-debug.apk', size: 100, downloadUrl: 'https://github.com/a/b/releases/download/v0.1.5/PrismFlow-android-debug.apk' },
  ];

  it('selects NSIS .exe, portable .zip, and rejects debug-only Android APKs', () => {
    expect(selectAppUpdateAsset(assets, { platform: 'windows', arch: 'x64', installMode: 'nsis' })?.name).toBe('PrismFlow-0.1.5-x64.exe');
    expect(selectAppUpdateAsset(assets, { platform: 'windows', arch: 'x64', installMode: 'portable' })?.name).toBe('PrismFlow-0.1.5-x64.zip');
    expect(selectAppUpdateAsset(assets, { platform: 'android' })?.name).toBe('PrismFlow-android.apk');
    expect(selectAppUpdateAsset([assets[3]], { platform: 'android' })).toBeUndefined();
  });

  const apk = (name: string) => ({ name, size: 42, downloadUrl: `https://example.com/${name}` });

  it('matches Android ABI suffixes case-insensitively and rejects unsigned and debug builds', () => {
    const invalid = [apk('app-DEBUG-arm64-v8a.apk'), apk('app-Unsigned-arm64-v8a.apk'), apk('app.apk.zip')];
    const arm64 = apk('PrismFlow-android-arm64-v8a.APK');
    const arm32 = apk('PrismFlow-android-armeabi-v7a.apk');
    const releases = [...invalid, ...assets, arm32, arm64];
    expect(selectAppUpdateAsset(releases, { platform: 'android', arch: 'ARM64-V8A' })).toBe(arm64);
    expect(selectAppUpdateAsset(releases, { platform: 'android', arch: 'armeabi-v7a' })).toBe(arm32);
    expect(selectAppUpdateAsset(invalid, { platform: 'android', arch: 'arm64-v8a' })).toBeUndefined();
  });

  it('prefers the canonical universal APK, then a generic APK, then the first signed split', () => {
    const splits = ['x86_64', 'x86', 'armeabi-v7a', 'arm64-v8a'].map((abi) => apk(`app-${abi}.apk`));
    const generic = apk('app-universal.apk');
    expect(selectAppUpdateAsset([...splits, generic, ...assets], { platform: 'android' })).toBe(assets[2]);
    expect(selectAppUpdateAsset([...splits, generic], { platform: 'android', arch: 'unknown' })).toBe(generic);
    expect(selectAppUpdateAsset(splits, { platform: 'android' })).toBe(splits[0]);
  });

  it('parses standard GNU sha256sum files with ./ and * prefixes', () => {
    const hash = 'A'.repeat(64);
    const map = parseSha256Sums(`${hash}  ./PrismFlow-0.1.5-x64.exe\n${'b'.repeat(64)} *PrismFlow-android.apk\ninvalid line\n`);
    expect(map.get('PrismFlow-0.1.5-x64.exe')).toBe('a'.repeat(64));
    expect(map.get('PrismFlow-android.apk')).toBe('b'.repeat(64));
    expect(map.size).toBe(2);
  });
});
