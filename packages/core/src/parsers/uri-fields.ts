import type { TlsSettings, TransportSettings } from '../types.js';
import { optionalMode } from '../utils/node-options.js';
import { normalizeEndpoint } from './shared.js';

export class ShareLinkError extends Error {}

export function splitOnce(input: string, delimiter: string): [string, string | undefined] {
  const index = input.indexOf(delimiter);
  return index < 0 ? [input, undefined] : [input.slice(0, index), input.slice(index + 1)];
}

export function parseAuthority(input: string, defaultPort?: number) {
  const at = input.lastIndexOf('@');
  const address = input.slice(at + 1).replace(/\/$/, '');
  const match = /^(\[[^\]]+\]|[^:[\]/\\]+)(?::(\d+))?$/.exec(address);
  if (!match) return undefined;
  const endpoint = normalizeEndpoint(match[1], match[2] ?? defaultPort ?? '');
  if (!endpoint) return undefined;
  return { endpoint, auth: at < 0 ? undefined : input.slice(0, at) };
}

export function queryValue(query: URLSearchParams, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = query.get(key);
    if (value !== null && value !== '') return value;
  }
  return undefined;
}

export function commaList(value?: string): string[] {
  return value?.split(',').map((part) => part.trim()).filter(Boolean) ?? [];
}

export function readFlag(value?: string | number | boolean): boolean | undefined {
  switch (String(value).toLowerCase()) {
    case '1':
    case 'true':
      return true;
    case '0':
    case 'false':
      return false;
    default:
      return undefined;
  }
}

export function numberField(value?: string | number, integer = false): number | undefined {
  if (value === undefined || !String(value).trim()) return undefined;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 && (!integer || Number.isSafeInteger(result)) ? result : undefined;
}

export function readTls(query: URLSearchParams, enabledByDefault = false): TlsSettings | undefined {
  const security = queryValue(query, 'security')?.toLowerCase();
  const mode = queryValue(query, 'tls')?.toLowerCase();
  const serverName = queryValue(query, 'sni', 'serverName', 'tlsServerName');
  const insecure = readFlag(queryValue(query,
    'allowInsecure', 'allow_insecure', 'skip-cert-verify', 'skip_cert_verify', 'insecure', 'tlsAllowInsecure'))
    ?? (readFlag(queryValue(query, 'verify_cert')) === false ? true : undefined);
  const alpn = commaList(queryValue(query, 'alpn'));
  const fingerprint = optionalMode(queryValue(query, 'fp'));
  const disableSni = readFlag(queryValue(query, 'disable_sni'));
  const publicKey = queryValue(query, 'pbk');
  const usesReality = security === 'reality' || mode === 'reality';
  if (usesReality && !publicKey) throw new ShareLinkError('Missing Reality public key');

  const enabled = usesReality || security === 'tls' || mode === 'tls'
    || (security !== 'none' && mode !== 'none' && (readFlag(mode) ?? enabledByDefault));
  if (!enabled && security !== 'none' && mode !== 'none' && readFlag(mode) !== false
    && !serverName && insecure === undefined && alpn.length === 0 && !fingerprint && disableSni === undefined) {
    return undefined;
  }
  const shortId = queryValue(query, 'sid');
  return {
    enabled,
    ...(serverName && { serverName }),
    ...(insecure !== undefined && { insecure }),
    ...(alpn.length > 0 && { alpn }),
    ...(fingerprint && { fingerprint }),
    ...(disableSni !== undefined && { disableSni }),
    ...(usesReality && publicKey && { reality: { publicKey, ...(shortId && { shortId }) } }),
  };
}

function readHeaders(input?: string): Record<string, string> | undefined {
  if (!input) return undefined;
  const value: unknown = JSON.parse(input);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function readTransport(query: URLSearchParams): TransportSettings | undefined {
  const network = queryValue(query, 'type', 'network', 'net')?.trim().toLowerCase();
  const path = queryValue(query, 'path', 'wsPath');
  const host = queryValue(query, 'host', 'wsHost');
  const serviceName = queryValue(query, 'serviceName', 'service_name');
  const headers = readHeaders(queryValue(query, 'headers', 'wsHeaders'));
  if (!network && !path && !host && !serviceName && !headers) return undefined;

  const type = network === 'h2' ? 'http' : network === 'raw' || network === 'none' ? 'tcp' : network ?? 'tcp';
  switch (type) {
    case 'xhttp':
    case 'splithttp':
      throw new ShareLinkError('XHTTP (SplitHTTP) is unsupported by sing-box');
    case 'tcp':
    case 'ws':
    case 'grpc':
    case 'http':
    case 'httpupgrade':
      return {
        type,
        ...(path && { path }),
        ...(host && { host }),
        ...(serviceName && { serviceName }),
        ...(headers && { headers }),
      };
    default:
      throw new ShareLinkError('Unsupported transport');
  }
}
