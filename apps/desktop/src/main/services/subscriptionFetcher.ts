import type { SubscriptionResponse } from '@prismflow/core';
import { desktopFetch, type DesktopFetch } from './networkClient';

export async function fetchSubscription(
  url: string, userAgent = 'PrismFlow/0.1.0', timeoutMs = 15_000, fetcher: DesktopFetch = desktopFetch,
): Promise<SubscriptionResponse> {
  const target = new URL(url);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('Expected an HTTP subscription URL');
  const response = await fetcher(target, {
    headers: { 'User-Agent': userAgent },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Subscription server returned HTTP ${response.status}`);
  }
  return { body: await response.text(), userInfoHeader: response.headers.get('subscription-userinfo') };
}
