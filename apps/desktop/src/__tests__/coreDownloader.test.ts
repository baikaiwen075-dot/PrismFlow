import { describe, expect, it } from 'vitest';
import { selectWindowsAsset } from '../main/services/coreDownloader';

describe('official sing-box assets', () => {
  const asset = (arch: string) => {
    const name = `sing-box-1.13.0-${arch}.zip`;
    return { name, browser_download_url: `https://github.com/SagerNet/sing-box/releases/download/v1.13.0/${name}` };
  };
  const assets = [asset('linux-amd64'), asset('windows-amd64-legacy'), asset('windows-arm64'), asset('windows-amd64')];

  it('matches the standard Windows amd64 and arm64 archives', () => {
    expect(selectWindowsAsset(assets, 'x64')).toEqual(assets[3]);
    expect(selectWindowsAsset(assets, 'arm64')).toEqual(assets[2]);
  });

  it('rejects unsupported architectures and missing assets', () => {
    expect(() => selectWindowsAsset(assets, 'ia32')).toThrow('Unsupported Windows architecture');
    expect(() => selectWindowsAsset([assets[1]], 'x64')).toThrow('No sing-box Windows amd64 archive');
  });
});
