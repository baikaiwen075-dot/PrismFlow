import type { ProxyNode, TlsSettings, TransportSettings } from '../types.js';
import { normalizeNodeOptions, optionalMode } from '../utils/node-options.js';
import { nodeFields, normalizeEndpoint } from './shared.js';

type Data = Record<string, unknown>;
type Section = 'proxies' | 'servers' | 'outbounds' | 'endpoints';

export class InvalidSubscriptionNode extends Error {}

export function asRecord(value: unknown): Data | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}

function required(value: unknown, field: string): string {
  const text = string(value);
  if (!text) throw new InvalidSubscriptionNode('Missing or invalid ' + field);
  return text;
}

function integer(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\s*\d+\s*$/.test(value))) {
    return undefined;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function boolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 1) return true;
  if (value === 'false' || value === '0' || value === 0) return false;
  return undefined;
}

function strings(value: unknown): string[] | undefined {
  const items: unknown[] = Array.isArray(value) ? value : (string(value)?.split(',') ?? []);
  const list = items.flatMap((item) => {
    const text = string(item)?.trim();
    return text ? [text] : [];
  });
  return list.length ? list : undefined;
}

function readTls(data: Data, clash: boolean, implicit: boolean): TlsSettings | undefined {
  const tls = asRecord(data.tls);
  const utls = asRecord(tls?.utls);
  const reality = asRecord(clash ? data['reality-opts'] : tls?.reality);
  const publicKey = string(clash ? reality?.['public-key'] : reality?.public_key);
  const realityEnabled = Boolean(publicKey) && boolean(reality?.enabled) !== false;
  const tlsEnabled = boolean(clash ? data.tls : tls?.enabled);
  const enabled = tlsEnabled ?? (implicit || realityEnabled);
  const insecure = boolean(clash ? data['skip-cert-verify'] : tls?.insecure);
  if (clash && string(data.fingerprint)) {
    throw new InvalidSubscriptionNode('TLS certificate pinning (fingerprint) is unsupported by sing-box');
  }
  const rawPubKeyPins = !clash ? tls?.certificate_public_key_sha256 : undefined;
  const certificatePublicKeySha256 = rawPubKeyPins !== undefined ? strings(rawPubKeyPins) : undefined;
  if (rawPubKeyPins !== undefined && !certificatePublicKeySha256?.length) {
    throw new InvalidSubscriptionNode('Invalid TLS certificate_public_key_sha256');
  }
  if (!clash && insecure && (strings(tls?.certificate)?.length || string(tls?.certificate_path))) {
    throw new InvalidSubscriptionNode('Custom TLS certificate pinning with insecure is unsupported');
  }
  if (!enabled && !tls && tlsEnabled === undefined) return undefined;
  return {
    enabled,
    serverName: string(clash ? data.servername ?? data.sni : tls?.server_name),
    insecure,
    alpn: strings(clash ? data.alpn : tls?.alpn),
    fingerprint: optionalMode(clash ? data['client-fingerprint'] : (utls?.enabled === false ? undefined : utls?.fingerprint)),
    disableSni: boolean(clash ? data['disable-sni'] : tls?.disable_sni),
    ...(certificatePublicKeySha256 ? { certificatePublicKeySha256 } : {}),
    reality: enabled && publicKey && realityEnabled
      ? { publicKey, shortId: string(clash ? reality?.['short-id'] : reality?.short_id) }
      : undefined,
  };
}

function readTransport(data: Data, clash: boolean): TransportSettings | undefined {
  const source = asRecord(data.transport);
  const network = string(clash ? data.network : source?.type)?.toLowerCase();
  if (!network) return undefined;
  const websocket = asRecord(data['ws-opts']);
  const upgraded = network === 'ws' && boolean(websocket?.['v2ray-http-upgrade']);
  const type = network === 'h2' ? 'http' : (upgraded ? 'httpupgrade' : network);
  if (type !== 'tcp' && type !== 'ws' && type !== 'grpc' && type !== 'http' && type !== 'httpupgrade') {
    throw new InvalidSubscriptionNode('Unsupported transport');
  }
  const options = clash
    ? asRecord(data[network + '-opts']) ?? (type === 'httpupgrade' ? websocket : undefined)
    : source;
  const headers = Object.fromEntries(
    Object.entries(asRecord(options?.headers) ?? {}).flatMap(([key, value]) => {
      const header = Array.isArray(value) ? strings(value)?.join(', ') : string(value);
      return header ? [[key, header]] : [];
    }),
  );
  const hostHeader = Object.entries(headers).find(([key]) => key.toLowerCase() === 'host')?.[1];
  const maxEarlyData = type === 'ws'
    ? integer(clash ? options?.['max-early-data'] : options?.max_early_data)
    : undefined;
  const earlyDataHeaderName = type === 'ws'
    ? string(clash ? options?.['early-data-header-name'] : options?.early_data_header_name)
    : undefined;
  return {
    type,
    path: string(Array.isArray(options?.path) ? options.path[0] : options?.path)
      ?? string(clash ? data['ws-path'] : undefined),
    host: strings(options?.host)?.join(',') ?? hostHeader,
    serviceName: string(clash ? options?.['grpc-service-name'] ?? data['grpc-service-name'] : options?.service_name),
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    ...(maxEarlyData !== undefined && maxEarlyData > 0 ? { maxEarlyData } : {}),
    ...(earlyDataHeaderName ? { earlyDataHeaderName } : {}),
  };
}

function pluginOptions(value: unknown, plugin?: string): string | undefined {
  const config = asRecord(value);
  if (!config) return string(value);
  const escape = (text: string) => text.replace(/[;=\\]/g, '\\$&');
  const options = Object.entries(config).flatMap(([key, value]) => {
    const name = plugin === 'obfs' && key === 'mode' ? 'obfs'
      : plugin === 'obfs' && key === 'host' ? 'obfs-host' : escape(key);
    if (plugin === 'v2ray-plugin' && key === 'mux' && typeof value === 'boolean') {
      return [name + '=' + Number(value)];
    }
    if (value === true) return [name];
    if (typeof value === 'string' || typeof value === 'number') return [name + '=' + escape(String(value))];
    return [];
  });
  return options.length ? options.join(';') : undefined;
}

function readBandwidth(value: unknown): number | undefined {
  if (typeof value === 'number') return integer(value);
  const match = /^(\d+)\s*(?:mbps|mbit\/s)?$/i.exec(string(value)?.trim() ?? '');
  return integer(match?.[1]);
}

function readReserved(value: unknown): number[] | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  let bytes: unknown = value;
  if (typeof value === 'string') {
    try {
      bytes = Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (byte) => byte.charCodeAt(0));
    } catch {
      throw new InvalidSubscriptionNode('Invalid WireGuard reserved bytes');
    }
  }
  if (
    !Array.isArray(bytes) || bytes.length !== 3 ||
    !bytes.every((byte: unknown): byte is number => typeof byte === 'number' && Number.isInteger(byte) && byte >= 0 && byte <= 255)
  ) {
    throw new InvalidSubscriptionNode('Invalid WireGuard reserved bytes');
  }
  return bytes;
}

function readWireGuardPeer(data: Data, endpoint: boolean): Data {
  if (Array.isArray(data.peers) && data.peers.length > 0) {
    const peer = asRecord(data.peers[0]);
    if (data.peers.length === 1 && peer) return peer;
    throw new InvalidSubscriptionNode('A WireGuard node must have a single peer');
  }
  if (endpoint) throw new InvalidSubscriptionNode('Missing WireGuard endpoint peer');
  return data;
}

function readWireGuardAddresses(data: Data, clash: boolean): string[] {
  const addresses = clash
    ? [string(data.ip), string(data.ipv6)].flatMap((ip, index) =>
      ip ? [ip.includes('/') ? ip : ip + (index === 0 ? '/32' : '/128')] : [])
    : strings(data.local_address ?? data.address);
  if (!addresses?.length) throw new InvalidSubscriptionNode('Missing WireGuard local address');
  return addresses;
}

function readAllowedIps(value: unknown, required: boolean): string[] | undefined {
  if (value === undefined && !required) return undefined;
  const ips = strings(value);
  if (!ips?.length || ips.some((ip) => !ip.includes('/'))) {
    throw new InvalidSubscriptionNode('Missing or invalid WireGuard allowed IPs');
  }
  return ips;
}

function readKeepalive(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const seconds = integer(value);
  if (seconds === undefined || seconds > 65535) {
    throw new InvalidSubscriptionNode('Invalid WireGuard keepalive interval');
  }
  return seconds;
}

const routingOutbounds = new Set(['direct', 'block', 'dns', 'selector', 'urltest']);

export function importSubscriptionNode(value: unknown, section: Section, groupId?: string): ProxyNode | undefined {
  const data = asRecord(value);
  if (!data) throw new InvalidSubscriptionNode('Expected a proxy configuration object');

  const clash = section === 'proxies';
  const modernEndpoint = section === 'endpoints';
  const type = section === 'servers' ? 'ss' : string(data.type)?.toLowerCase();
  if (section === 'outbounds' && type && routingOutbounds.has(type)) return undefined;

  const peer = type === 'wireguard' ? readWireGuardPeer(data, modernEndpoint) : data;
  const port = clash ? peer.port : (modernEndpoint ? peer.port : peer.server_port);
  const server = modernEndpoint ? peer.address : peer.server;
  const endpoint = typeof server === 'string' && (typeof port === 'string' || typeof port === 'number')
    ? normalizeEndpoint(server, port)
    : undefined;
  if (!endpoint) throw new InvalidSubscriptionNode('Missing or invalid proxy server or port');

  const name = string(clash ? data.name : (section === 'servers' ? data.remarks : data.tag));
  const base = nodeFields(endpoint, name, groupId);
  const tls = (implicit = false) => readTls(data, clash, implicit);
  const transport = () => readTransport(data, clash);

  switch (type) {
    case 'vless':
      return normalizeNodeOptions({
        ...base, protocol: 'vless', uuid: required(data.uuid, 'UUID'),
        flow: string(data.flow), encryption: string(data.encryption), tls: tls(), transport: transport(),
      });
    case 'vmess':
      return {
        ...base, protocol: 'vmess', uuid: required(data.uuid, 'UUID'),
        alterId: integer(clash ? data.alterId : data.alter_id),
        security: string(clash ? data.cipher : data.security),
        tls: tls(), transport: transport(),
      };
    case 'trojan':
      return {
        ...base, protocol: 'trojan', password: required(data.password, 'password'),
        tls: tls(clash), transport: transport(),
      };
    case 'ss':
    case 'shadowsocks': {
      const plugin = optionalMode(data.plugin);
      const obfs = clash && plugin === 'obfs';
      const method = required(clash ? data.cipher : data.method, 'cipher');
      return {
        ...base, protocol: 'shadowsocks', method,
        password: method === 'none' && data.password === '' ? '' : required(data.password, 'password'),
        plugin: obfs ? 'obfs-local' : plugin,
        pluginOpts: plugin
          ? pluginOptions(clash ? data['plugin-opts'] : data.plugin_opts, clash ? plugin : undefined)
          : undefined,
      };
    }
    case 'hy2':
    case 'hysteria2': {
      const obfs = asRecord(data.obfs);
      return normalizeNodeOptions({
        ...base, protocol: 'hysteria2', password: required(data.password, 'password'),
        obfs: string(obfs ? obfs.type : data.obfs),
        obfsPassword: string(obfs ? obfs.password : data['obfs-password']),
        upMbps: readBandwidth(clash ? data.up : data.up_mbps),
        downMbps: readBandwidth(clash ? data.down : data.down_mbps),
        tls: tls(true),
      });
    }
    case 'tuic':
      return {
        ...base, protocol: 'tuic', uuid: required(data.uuid, 'UUID'), password: required(data.password, 'password'),
        congestionControl: string(clash ? data['congestion-controller'] : data.congestion_control),
        udpRelayMode: string(clash ? data['udp-relay-mode'] : data.udp_relay_mode),
        zeroRttHandshake: boolean(clash ? data['reduce-rtt'] : data.zero_rtt_handshake),
        tls: tls(true),
      };
    case 'wireguard':
      return {
        ...base, protocol: 'wireguard', privateKey: required(clash ? data['private-key'] : data.private_key, 'private key'),
        peerPublicKey: required(clash ? peer['public-key'] : peer.public_key ?? peer.peer_public_key, 'peer public key'),
        preSharedKey: string(clash ? peer['pre-shared-key'] : peer.pre_shared_key),
        localAddress: readWireGuardAddresses(data, clash),
        reserved: readReserved(peer.reserved ?? data.reserved), mtu: integer(data.mtu),
        allowedIps: readAllowedIps(clash ? peer['allowed-ips'] : peer.allowed_ips, modernEndpoint),
        persistentKeepaliveInterval: readKeepalive(
          clash ? peer['persistent-keepalive'] ?? data['persistent-keepalive'] : peer.persistent_keepalive_interval,
        ),
      };
    case 'socks':
    case 'socks5': {
      const rawVersion = data.version ?? '5';
      const version = type === 'socks5' ? '5' : typeof rawVersion === 'number' ? String(rawVersion) : rawVersion;
      if (version !== '4' && version !== '4a' && version !== '5') {
        throw new InvalidSubscriptionNode('Unsupported SOCKS version');
      }
      if (tls()?.enabled) throw new InvalidSubscriptionNode('SOCKS over TLS is unsupported by sing-box');
      return { ...base, protocol: 'socks', username: string(data.username), password: string(data.password), version };
    }
    case 'http':
    case 'https':
      return { ...base, protocol: 'http', username: string(data.username), password: string(data.password), tls: tls(type === 'https') };
    default:
      throw new InvalidSubscriptionNode('Unsupported proxy protocol');
  }
}
