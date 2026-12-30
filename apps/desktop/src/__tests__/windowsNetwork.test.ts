import { describe, expect, it, vi } from 'vitest';
import { resolveWindowsDefaultInterface } from '../main/services/windowsNetwork';

describe('resolveWindowsDefaultInterface', () => {
  const resolveHelper = () => 'fixture.exe';

  it('requests the read-only command and returns only the trimmed first line', async () => {
    const runHelper = vi.fn(async () => '  以太网 2  \r\nWi-Fi\r\n');
    expect(await resolveWindowsDefaultInterface({ platform: 'win32', resolveHelper, runHelper })).toBe('以太网 2');
    expect(runHelper).toHaveBeenCalledExactlyOnceWith('fixture.exe', 'default-interface');
  });

  it.each(['', '  \nEthernet', 'Wi\0Fi', 'Wi\tFi', 'Wi\x1fFi', 'Wi\x7fFi'])(
    'rejects empty or invalid interface name %j', async (output) => {
      expect(await resolveWindowsDefaultInterface({ platform: 'win32', resolveHelper, runHelper: async () => output }))
        .toBeUndefined();
    },
  );

  it('skips helper lookup outside Windows and does not run a missing helper', async () => {
    const lookup = vi.fn(() => undefined);
    const runHelper = vi.fn(async () => 'Ethernet');
    expect(await resolveWindowsDefaultInterface({ platform: 'linux', resolveHelper: lookup, runHelper })).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    expect(await resolveWindowsDefaultInterface({ platform: 'win32', resolveHelper: lookup, runHelper })).toBeUndefined();
    expect(lookup).toHaveBeenCalledOnce();
    expect(runHelper).not.toHaveBeenCalled();
  });

  it('tolerates helper failures', async () => {
    const runHelper = vi.fn(async () => { throw new Error('helper unavailable'); });
    expect(await resolveWindowsDefaultInterface({ platform: 'win32', resolveHelper, runHelper })).toBeUndefined();
    expect(runHelper).toHaveBeenCalledOnce();
  });
});
