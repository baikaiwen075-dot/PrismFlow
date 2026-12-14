import type { ProxyNode } from '../types.js';
import { normalizeNodeOptions } from '../utils/node-options.js';
import { decodeBase64, nodeFields, normalizeEndpoint } from './shared.js';
import {
  commaList, numberField, parseAuthority, queryValue, readFlag, readTls, readTransport, ShareLinkError, splitOnce,
} from './uri-fields.js';

export { serializeProxyUri } from './uri-serialize.js';

const schemes = new Set([
  'vless', 'vmess', 'trojan', 'ss', 'hy2', 'hysteria2', 'tuic', 'wg', 'wireguard',
  'socks', 'socks4', 'socks4a', 'socks5', 'http', 'https',
]);

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function scalarField(value: unknown): string | number | undefined {
  if (typeof value === 'number') return value;
  return stringField(value);
}

function readObject(value: string): Record<string, unknown> | undefined {
  const parsed: unknown = JSON.parse(value);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  return undefined;
}

function parseVmessJson(
  encoded: string, rawUri: string, name: string | undefined, options: URLSearchParams, groupId?: string,
): ProxyNode | null {
  const payload = encoded.replace(/\s+/g, '');
  const decoded = decodeBase64(payload) ?? decodeBase64(decodeURIComponent(payload).replace(/\s+/g, ''));
  if (!decoded) return null;
  if (!decoded.trimStart().startsWith('{')) {
    const authority = parseAuthority(decoded.trim());
    const [security, uuid] = splitOnce(authority?.auth ?? '', ':');
    if (!authority || !security || !uuid?.trim()) return null;
    const obfs = queryValue(options, 'obfs')?.toLowerCase();
    if (obfs && !queryValue(options, 'type', 'network', 'net')) {
      options.set('type', obfs === 'websocket' ? 'ws' : obfs === 'http' ? 'tcp' : obfs);
    }
    return {
      ...nodeFields(authority.endpoint, name || queryValue(options, 'remarks'), groupId, rawUri),
      protocol: 'vmess', uuid: uuid.trim(), security,
      alterId: numberField(queryValue(options, 'alterId', 'aid'), true),
      transportHeaderType: obfs === 'http' ? 'http' : undefined,
      tls: readTls(options), transport: readTransport(options),
    };
  }
  const json = readObject(decoded);
  if (!json) return null;

  const uuid = stringField(json.id)?.trim();
  const server = stringField(json.add)?.trim();
  const port = scalarField(json.port);
  const endpoint = server && port !== undefined ? normalizeEndpoint(server, typeof port === 'string' ? port.trim() : port) : undefined;
  if (!uuid || !endpoint) return null;

  const query = new URLSearchParams();
  const fields = {
    tls: json.tls, sni: json.sni, alpn: Array.isArray(json.alpn) ? json.alpn.filter((item) => typeof item === 'string').join(',') : json.alpn,
    fp: json.fp, insecure: json.insecure, allowInsecure: json.allowInsecure,
    'skip-cert-verify': json['skip-cert-verify'], skip_cert_verify: json.skip_cert_verify, verify_cert: json.verify_cert,
    disable_sni: json.disable_sni, pbk: json.pbk, sid: json.sid, type: typeof json.net === 'string' ? json.net.trim() || 'tcp' : undefined,
    host: json.host,
    headers: json.headers && typeof json.headers === 'object' ? JSON.stringify(json.headers) : json.headers,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      query.set(key, String(value));
    }
  }
  if (typeof json.path === 'string') query.set(json.net === 'grpc' ? 'serviceName' : 'path', json.path);
  const serviceName = stringField(json.serviceName);
  if (serviceName) query.set('serviceName', serviceName);

  return {
    ...nodeFields(endpoint, name || stringField(json.ps), groupId, rawUri),
    protocol: 'vmess',
    uuid,
    alterId: numberField(scalarField(json.aid) ?? scalarField(json.alterId), true),
    security: stringField(json.scy) ?? stringField(json.security),
    transportHeaderType: stringField(json.type),
    tls: readTls(query),
    transport: readTransport(query),
  };
}

function parseSs(location: string, options: URLSearchParams, name: string | undefined, uri: string, groupId?: string): ProxyNode | null {
  const legacy = !location.includes('@');
  const address = legacy ? decodeBase64(decodeURIComponent(location)) : location;
  const authority = address && parseAuthority(address);
  if (!authority || !authority.auth) return null;

  const userinfo = authority.auth;
  const plain = !legacy && userinfo.includes(':');
  const credentials = legacy || plain ? userinfo : decodeBase64(decodeURIComponent(userinfo));
  if (!credentials) return null;
  const [rawMethod, rawPassword] = splitOnce(credentials, ':');
  if (!rawMethod || rawPassword === undefined) return null;
  const method = plain ? decodeURIComponent(rawMethod) : rawMethod;
  const password = plain ? decodeURIComponent(rawPassword) : rawPassword;
  if (!password && method !== 'none') return null;
  const [plugin, pluginOpts] = splitOnce(queryValue(options, 'plugin') ?? '', ';');
  return {
    ...nodeFields(authority.endpoint, name, groupId, uri),
    protocol: 'shadowsocks', method, password, plugin: plugin || undefined, pluginOpts,
  };
}

function parseStandardVmess(auth: string, query: URLSearchParams) {
  const encoded = decodeBase64(auth);
  const user = encoded?.startsWith('{') ? readObject(encoded) : undefined;
  const uuid = '[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}';
  const encodedCredentials = new RegExp(`^(?:(?:auto|aes-128-gcm|chacha20-poly1305|none|zero):)?${uuid}(?::\\d+)?$`, 'i');
  const [id, aid] = splitOnce(encoded && encodedCredentials.test(encoded) ? encoded : auth, ':');
  const usesSecurityPrefix = /^(?:auto|aes-128-gcm|chacha20-poly1305|none|zero)$/i.test(id);
  return {
    uuid: stringField(user?.id) ?? (usesSecurityPrefix ? aid ?? '' : id),
    alterId: numberField(queryValue(query, 'alterId', 'aid') ?? scalarField(user?.alterId) ?? (usesSecurityPrefix ? undefined : aid), true),
    security: queryValue(query, 'encryption', 'scy') ?? stringField(user?.security) ?? (usesSecurityPrefix ? id : undefined),
  };
}

function parseQuery(input: string): URLSearchParams {
  // Preserve raw Base64 characters in key fields alongside form-encoded query values.
  return new URLSearchParams(input.split('&').map((pair) => {
    const [key, value] = splitOnce(pair, '=');
    return value !== undefined && /^(?:pbk|privateKey|private_key|publickey|publicKey|public_key|psk|presharedkey|preSharedKey)$/.test(key)
      ? `${key}=${value.replace(/\+/g, '%2B')}`
      : pair;
  }).join('&'));
}

function parseShareLink(uri: string, scheme: string, payload: string, groupId?: string): ProxyNode | null {
  const [body, fragment] = splitOnce(payload, '#');
  const [location, parameters] = splitOnce(body, '?');
  const query = parseQuery(parameters ?? '');
  const name = fragment === undefined ? undefined : decodeURIComponent(fragment);
  if (scheme === 'ss') return parseSs(location, query, name, uri, groupId);
  if (scheme === 'vmess' && !location.includes('@')) return parseVmessJson(location, uri, name, query, groupId);

  const defaults: Record<string, number> = { http: 80, https: 443, hy2: 443, hysteria2: 443, trojan: 443, tuic: 443 };
  const isSocks = scheme.startsWith('socks');
  const legacySocks = isSocks && !location.includes('@') && !location.includes(':')
    ? decodeBase64(decodeURIComponent(location))
    : undefined;
  const authority = parseAuthority(legacySocks?.includes('@') ? legacySocks : location, isSocks ? 1080 : defaults[scheme]);
  if (!authority) return null;

  const auth = authority.auth === undefined ? '' : legacySocks?.includes('@') ? authority.auth : decodeURIComponent(authority.auth);
  const common = nodeFields(authority.endpoint, name, groupId, uri);
  const get = (...keys: string[]) => queryValue(query, ...keys);
  switch (scheme) {
    case 'vless':
      return auth ? {
        ...common, protocol: 'vless', uuid: auth, flow: get('flow'), encryption: get('encryption'),
        tls: readTls(query), transport: readTransport(query),
      } : null;
    case 'vmess': {
      const credentials = parseStandardVmess(auth, query);
      return credentials.uuid ? {
        ...common, protocol: 'vmess', ...credentials, tls: readTls(query), transport: readTransport(query),
      } : null;
    }
    case 'trojan':
      return auth ? {
        ...common, protocol: 'trojan', password: auth, tls: readTls(query, true), transport: readTransport(query),
      } : null;
    case 'hy2':
    case 'hysteria2':
      if (get('pinSHA256', 'pinsha256', 'pin_sha256')) {
        throw new ShareLinkError('Hysteria2 certificate pinning (pinSHA256) is unsupported by sing-box');
      }
      return {
        ...common, protocol: 'hysteria2', password: auth, tls: readTls(query, true),
        obfs: get('obfs'), obfsPassword: get('obfs-password', 'obfsPassword'),
        upMbps: numberField(get('upmbps', 'upMbps', 'up_mbps', 'up')?.trim().replace(/mbps$/i, '')),
        downMbps: numberField(get('downmbps', 'downMbps', 'down_mbps', 'down')?.trim().replace(/mbps$/i, '')),
      };
    case 'tuic': {
      const rawCredentials = authority.auth ?? '';
      const separateFields = rawCredentials.includes(':');
      const [uuid, password] = splitOnce(separateFields ? rawCredentials : auth, ':');
      if (!uuid || !password) return null;
      return {
        ...common, protocol: 'tuic',
        uuid: separateFields ? decodeURIComponent(uuid) : uuid,
        password: separateFields ? decodeURIComponent(password) : password,
        tls: readTls(query, true),
        congestionControl: get('congestion_control', 'cc'), udpRelayMode: get('udp_relay_mode', 'udp-relay-mode'),
        zeroRttHandshake: readFlag(get('zero_rtt_handshake')),
      };
    }
    case 'wireguard':
    case 'wg': {
      const privateKey = get('privateKey', 'private_key') ?? auth;
      const peerPublicKey = get('publickey', 'publicKey', 'public_key');
      const localAddress = query.getAll('address').flatMap(commaList);
      if (!privateKey || !peerPublicKey || localAddress.length === 0) return null;
      const allowedIpParameters = ['allowedIPs', 'allowedIps', 'allowed_ips'].flatMap((key) => query.getAll(key));
      const allowedIps = allowedIpParameters.flatMap(commaList);
      if (allowedIpParameters.length > 0 && allowedIps.length === 0) return null;
      const rawReserved = get('reserved');
      const reserved = rawReserved ? rawReserved.split(',').map((part) => numberField(part, true) ?? NaN) : undefined;
      if (reserved && (reserved.length !== 3 || reserved.some((value) => !Number.isInteger(value) || value > 255))) return null;
      return {
        ...common, protocol: 'wireguard', privateKey, peerPublicKey, localAddress, reserved,
        preSharedKey: get('psk', 'presharedkey', 'preSharedKey'), mtu: numberField(get('mtu'), true),
        allowedIps: allowedIps.length ? allowedIps : undefined,
        persistentKeepaliveInterval: numberField(get('keepalive', 'persistent_keepalive_interval'), true),
      };
    }
    case 'socks':
    case 'socks4':
    case 'socks4a':
    case 'socks5':
    case 'http':
    case 'https': {
      let credentials = authority.auth ?? '';
      let decodedCredentials = legacySocks?.includes('@');
      if (scheme === 'socks' && !decodedCredentials && credentials && !credentials.includes(':')) {
        const decoded = decodeBase64(decodeURIComponent(credentials));
        if (decoded?.includes(':')) {
          credentials = decoded;
          decodedCredentials = true;
        }
      }
      const [user, pass] = splitOnce(credentials, ':');
      const username = (decodedCredentials ? user : decodeURIComponent(user)) || undefined;
      const password = pass === undefined ? undefined : decodedCredentials ? pass : decodeURIComponent(pass);
      if (isSocks) {
        const version = get('version') ?? (scheme === 'socks' ? '5' : scheme.slice(5));
        if (version !== '4' && version !== '4a' && version !== '5') return null;
        return { ...common, protocol: 'socks', username, password, version };
      }
      return { ...common, protocol: 'http', username, password, tls: readTls(query, scheme === 'https') };
    }
    default:
      return null;
  }
}

function readUri(raw: string, groupId?: string): { node: ProxyNode } | { node: null; reason: string } {
  const uri = raw.trim();
  const match = /^([a-z][\w+.-]*):\/\/([\s\S]*)$/i.exec(uri);
  if (!match) return { node: null, reason: 'Expected a share link' };
  const scheme = match[1].toLowerCase();
  if (scheme !== 'vmess' && /[\r\n]/.test(match[2])) return { node: null, reason: 'Expected a share link' };
  if (!schemes.has(scheme)) return { node: null, reason: 'Unsupported proxy protocol' };
  try {
    const node = parseShareLink(uri, scheme, match[2], groupId);
    return node ? { node: normalizeNodeOptions(node) } : { node: null, reason: 'Invalid or incomplete proxy settings' };
  } catch (error) {
    return { node: null, reason: error instanceof ShareLinkError ? error.message : 'Invalid or unsupported share link settings' };
  }
}

export function parseProxyUri(uri: string, groupId?: string): ProxyNode | null {
  return readUri(uri, groupId).node;
}

export function parseProxyUris(input: string, groupId?: string): {
  nodes: ProxyNode[];
  errors: Array<{ line: number; raw: string; reason: string }>;
} {
  const nodes: ProxyNode[] = [];
  const errors: Array<{ line: number; raw: string; reason: string }> = [];
  for (const [index, raw] of input.split(/\r\n|\n|\r/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const result = readUri(line, groupId);
    if (result.node) nodes.push(result.node);
    else errors.push({ line: index + 1, raw, reason: result.reason });
  }
  return { nodes, errors };
}
