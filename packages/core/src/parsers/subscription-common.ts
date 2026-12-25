import type { ProxyNode, SubscriptionUsage } from '../types.js';
import { decodeBase64 } from './shared.js';
import { parseProxyUris } from './uri.js';
import { importSubscriptionNode, InvalidSubscriptionNode, asRecord } from './subscription-node.js';

export type SubscriptionFormat =
  | 'base64-uri'
  | 'plain-uri'
  | 'clash-yaml'
  | 'sing-box-json'
  | 'sip008'
  | 'unknown';

export interface ParsedSubscription {
  format: SubscriptionFormat;
  nodes: ProxyNode[];
  errors: string[];
}

function readEntries(
  result: ParsedSubscription,
  section: 'proxies' | 'servers' | 'outbounds' | 'endpoints',
  entries: unknown,
  groupId?: string,
): void {
  if (!Array.isArray(entries)) {
    result.errors.push(`${section} must be an array`);
    return;
  }
  entries.forEach((entry: unknown, index) => {
    try {
      const node = importSubscriptionNode(entry, section, groupId);
      if (node) result.nodes.push(node);
    } catch (error) {
      if (!(error instanceof InvalidSubscriptionNode)) throw error;
      result.errors.push(`${section}[${index + 1}]: ${error.message}`);
    }
  });
}

function hasKey(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function readStructured(value: unknown, groupId?: string): ParsedSubscription | undefined {
  const document = asRecord(value);
  if (!document) return undefined;

  if (hasKey(document, 'proxies')) {
    const result: ParsedSubscription = { format: 'clash-yaml', nodes: [], errors: [] };
    readEntries(result, 'proxies', document.proxies, groupId);
    return result;
  }

  if (hasKey(document, 'outbounds') || hasKey(document, 'endpoints')) {
    const result: ParsedSubscription = { format: 'sing-box-json', nodes: [], errors: [] };
    if (hasKey(document, 'outbounds')) {
      readEntries(result, 'outbounds', document.outbounds, groupId);
    }
    if (hasKey(document, 'endpoints')) {
      readEntries(result, 'endpoints', document.endpoints, groupId);
    }
    return result;
  }

  if (hasKey(document, 'servers')) {
    const result: ParsedSubscription = { format: 'sip008', nodes: [], errors: [] };
    readEntries(result, 'servers', document.servers, groupId);
    return result;
  }

  return undefined;
}

function readUris(content: string, format: 'plain-uri' | 'base64-uri', groupId?: string): ParsedSubscription {
  const { nodes, errors } = parseProxyUris(content, groupId);
  return { format, nodes, errors: errors.map(({ line, reason }) => `Line ${line}: ${reason}`) };
}

const uriLine = /^\s*[a-z][a-z\d+.-]*:\/\//im;

export function isClashYamlCandidate(text: string): boolean {
  return /(?:^|[{,\n])\s*(?:proxies|["']proxies["'])\s*:/.test(text);
}

// Undefined signals that only a YAML parser can resolve the format.
export function parseSubscriptionNonYaml(content: string, groupId?: string): ParsedSubscription | undefined {
  const text = content.trim();
  if (!text) return { format: 'unknown', nodes: [], errors: ['Subscription is empty'] };

  // JSON and YAML can embed URLs, so check structured content before URI lists.
  if (text.startsWith('{') || text.startsWith('[')) {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      // Clash also accepts flow-style YAML.
    }
    const result = readStructured(document, groupId);
    if (result) return result;
  }

  if (isClashYamlCandidate(text)) return undefined;
  return readUriList(content, groupId);
}

export function readClashYaml(
  content: string,
  parse: (text: string) => unknown,
  groupId?: string,
): ParsedSubscription {
  let document: unknown;
  try {
    document = parse(content.trim());
  } catch {
    return { format: 'clash-yaml', nodes: [], errors: ['Invalid Clash YAML subscription'] };
  }
  const result = readStructured(document, groupId);
  return result?.format === 'clash-yaml' ? result : readUriList(content, groupId);
}

function readUriList(content: string, groupId?: string): ParsedSubscription {
  if (uriLine.test(content)) return readUris(content, 'plain-uri', groupId);
  const decoded = decodeBase64(content.trim());
  if (decoded && uriLine.test(decoded)) return readUris(decoded, 'base64-uri', groupId);

  return { format: 'unknown', nodes: [], errors: ['Unrecognized subscription format'] };
}

export function parseSubscriptionUserInfo(header?: string | null): SubscriptionUsage | undefined {
  const usage = { upload: 0, download: 0, total: 0, expire: 0 };
  if (!header) return undefined;

  const fields = ['upload', 'download', 'total', 'expire'] as const;
  let found = false;
  for (const part of header.split(';')) {
    const match = /^\s*([a-z]+)\s*=\s*(\d+)\s*$/i.exec(part);
    if (!match) continue;
    const key = fields.find((field) => field === match[1].toLowerCase());
    const value = Number(match[2]);
    if (key && Number.isSafeInteger(value)) {
      usage[key] = value;
      found = true;
    }
  }
  return found ? usage : undefined;
}
