import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAppUpdate } from '../main/services/updateChecker';

const repo = 'example/prismflow-test';
const release = {
  tag_name: 'v0.2.0',
  html_url: `https://github.com/${repo}/releases/tag/v0.2.0`,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('checkAppUpdate', () => {
  it('calls the GitHub API with a user agent and a 15 second timeout', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(release));
    vi.stubGlobal('fetch', fetch);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await expect(checkAppUpdate('0.1.0', repo)).resolves.toMatchObject({
      currentVersion: '0.1.0', latestVersion: '0.2.0', hasUpdate: true, releaseUrl: release.html_url,
    });
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(fetch).toHaveBeenCalledWith(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { 'User-Agent': 'PrismFlow/0.1.0', Accept: 'application/vnd.github+json' },
      redirect: 'error', signal: expect.any(AbortSignal),
    });
  });

  it('rejects an invalid slug before issuing a request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(checkAppUpdate('0.1.0', 'https://example.com')).rejects.toThrow('Invalid GitHub repository');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('propagates cancellation from the caller and timeout', async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.stubGlobal('fetch', vi.fn((_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    ));
    const caller = new AbortController();
    const pending = checkAppUpdate('0.1.0', repo, caller.signal);
    caller.abort(new Error('Application is closing'));
    await expect(pending).rejects.toThrow('Application is closing');
    const slow = checkAppUpdate('0.1.0', repo);
    deadline.abort(new DOMException('Timed out', 'TimeoutError'));
    await expect(slow).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('reports a GitHub failure or invalid release URL', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ ...release, html_url: 'https://example.com/release' })));
    await expect(checkAppUpdate('0.1.0', repo)).rejects.toThrow('HTTP 404');
    await expect(checkAppUpdate('0.1.0', repo)).rejects.toThrow('Invalid GitHub release');
  });
});
