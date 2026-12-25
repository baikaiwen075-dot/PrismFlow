import { parse as parseYaml } from 'yaml';
import { parseSubscriptionNonYaml, readClashYaml, type ParsedSubscription } from './subscription-common.js';

export { parseSubscriptionUserInfo, type ParsedSubscription, type SubscriptionFormat } from './subscription-common.js';

export function parseSubscriptionContent(content: string, groupId?: string): ParsedSubscription {
  return parseSubscriptionNonYaml(content, groupId) ?? readClashYaml(content, parseYaml, groupId);
}
