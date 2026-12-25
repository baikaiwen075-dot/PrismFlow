import { parseSubscriptionNonYaml, readClashYaml, type ParsedSubscription } from './subscription-common.js';

export { parseSubscriptionUserInfo } from './subscription-common.js';

export async function parseSubscriptionContentAsync(content: string, groupId?: string): Promise<ParsedSubscription> {
  const result = parseSubscriptionNonYaml(content, groupId);
  if (result) return result;
  const { parse: parseYaml } = await import('yaml');
  return readClashYaml(content, parseYaml, groupId);
}
