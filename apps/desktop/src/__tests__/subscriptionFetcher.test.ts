import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { fetchSubscription } from '../main/services/subscriptionFetcher';
import { listen } from './fixtures';

it('fetches a subscription with the requested agent and returns usage metadata', async () => {
  const port = await listen(createServer((req, res) => {
    if (req.headers['user-agent'] !== 'Mock/1.0') { res.writeHead(400).end(); return; }
    res.setHeader('subscription-userinfo', 'upload=10; download=20; total=100');
    res.end('mock-list');
  }));
  const url = `http://127.0.0.1:${port}/subscription`;
  expect(await fetchSubscription(url, 'Mock/1.0')).toEqual({
    body: 'mock-list', userInfoHeader: 'upload=10; download=20; total=100',
  });
  await expect(fetchSubscription(url)).rejects.toThrow('HTTP 400');
});

it('aborts streaming subscription responses that exceed the maximum byte limit', async () => {
  const port = await listen(createServer((_req, res) => {
    res.setHeader('Transfer-Encoding', 'chunked');
    res.end('x'.repeat(2048));
  }));
  await expect(fetchSubscription(`http://127.0.0.1:${port}/huge`, 'Mock/1.0', 5000, undefined, 1024))
    .rejects.toThrow('Subscription response exceeds 16 MB');
});
