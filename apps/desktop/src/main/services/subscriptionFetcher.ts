import type { SubscriptionResponse } from '@prismflow/core';
import { desktopFetch, type DesktopFetch } from './networkClient';

export const MAX_SUBSCRIPTION_BYTES = 16 * 1024 * 1024;
const TOO_LARGE = 'Subscription response exceeds 16 MB';

export async function fetchSubscription(
  url: string, userAgent = 'PrismFlow/0.1.0', timeoutMs = 15_000, fetcher: DesktopFetch = desktopFetch,
  maxBytes = MAX_SUBSCRIPTION_BYTES,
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
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new Error(TOO_LARGE);
  }
  const userInfoHeader = response.headers.get('subscription-userinfo');
  if (!response.body) {
    const body = await response.text();
    if (Buffer.byteLength(body, 'utf8') > maxBytes) throw new Error(TOO_LARGE);
    return { body, userInfoHeader };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(TOO_LARGE);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)), total);
  return { body: merged.toString('utf8'), userInfoHeader };
}
