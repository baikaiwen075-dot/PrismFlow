import { normalizeEndpoint } from '../parsers/shared.js';
import { parseProxyUri, serializeProxyUri } from '../parsers/uri.js';
import type { AppSettings, ProxyNode, SingBoxConfigOptions, TlsSettings, TransportSettings } from '../types.js';
import { normalizeNodeOptions } from '../utils/node-options.js';

const shadowsocksMethods = new Set([
  'none', 'aes-128-gcm', 'aes-192-gcm', 'aes-256-gcm',
  'chacha20-ietf-poly1305', 'xchacha20-ietf-poly1305',
  '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305',
  'aes-128-ctr', 'aes-192-ctr', 'aes-256-ctr', 'aes-128-cfb', 'aes-192-cfb', 'aes-256-cfb',
  'rc4-md5', 'chacha20-ietf', 'xchacha20',
]);

function isIpPrefix(value: string): boolean {
  const [address, bits, ...rest] = value.split('/');
  if (rest.length || !bits || !/^\d+$/.test(bits)) return false;
  if (address.includes(':')) {
    return /^[A-Fa-f0-9:.]+$/.test(address) && Number(bits) <= 128 && !!normalizeEndpoint(address, 1);
  }
  return /^\d+\.\d+\.\d+\.\d+$/.test(address) && Number(bits) <= 32 &&
    normalizeEndpoint(address, 1)?.server === address;
}

export function isUsableSecondaryNode(input: ProxyNode, schema?: SingBoxConfigOptions['schema']): boolean {
  const node = normalizeNodeOptions(input);
  const modern = schema === 'modern';
  if (!Number.isInteger(node.port) || !normalizeEndpoint(node.server, node.port)) return false;
  if (!parseProxyUri(serializeProxyUri(node), node.groupId)) return false;
  if (!modern && node.tls?.certificatePublicKeySha256?.length) return false;
  if (node.protocol === 'wireguard') {
    const key = /^[A-Za-z0-9+/]{43}=$/;
    return key.test(node.privateKey) && key.test(node.peerPublicKey) &&
      (!node.preSharedKey || key.test(node.preSharedKey)) &&
      node.localAddress.every(isIpPrefix) && (node.allowedIps?.every(isIpPrefix) ?? true);
  }
  if (node.protocol === 'vless') {
    return typeof node.uuid === 'string' &&
      (!node.flow || node.flow === 'xtls-rprx-vision') &&
      (!node.encryption || node.encryption === 'none');
  }
  if (node.protocol === 'shadowsocks') {
    return typeof node.password === 'string' && shadowsocksMethods.has(node.method) &&
      (!node.plugin || ['obfs', 'obfs-local', 'v2ray-plugin'].includes(node.plugin));
  }
  if (node.protocol === 'hysteria2' && node.obfs) {
    const supported = modern ? ['salamander', 'gecko'] : ['salamander'];
    return supported.includes(node.obfs) && !!node.obfsPassword;
  }
  if (node.protocol === 'trojan' || node.protocol === 'hysteria2') return typeof node.password === 'string';
  if (node.protocol === 'tuic') return typeof node.uuid === 'string' && typeof node.password === 'string';
  return true;
}

function defined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function hysteriaBandwidth(mbps: number | undefined, defaultMbps: number | undefined): number | undefined {
  const bandwidth = mbps !== undefined && Number.isFinite(mbps) && mbps > 0 ? mbps : defaultMbps;
  return bandwidth !== undefined && Number.isFinite(bandwidth) && bandwidth > 0
    ? Math.max(1, Math.floor(bandwidth)) : undefined;
}

function buildTls(tls: TlsSettings | undefined, modern: boolean): Record<string, unknown> | undefined {
  if (!tls?.enabled) return undefined;
  const pins = tls.certificatePublicKeySha256?.filter(Boolean);
  if (pins?.length && !modern) {
    throw new Error('TLS certificate_public_key_sha256 requires sing-box 1.12 or newer');
  }
  return defined({
    enabled: true,
    server_name: tls.serverName,
    insecure: tls.insecure,
    disable_sni: tls.disableSni,
    alpn: tls.alpn,
    certificate_public_key_sha256: pins?.length ? pins : undefined,
    utls: tls.fingerprint || tls.reality
      ? { enabled: true, fingerprint: tls.fingerprint || 'chrome' }
      : undefined,
    reality: tls.reality
      ? defined({ enabled: true, public_key: tls.reality.publicKey, short_id: tls.reality.shortId })
      : undefined,
  });
}

function buildTransport(transport: TransportSettings | undefined): Record<string, unknown> | undefined {
  if (!transport || transport.type === 'tcp') return undefined;
  const { type, path, host, headers, serviceName, maxEarlyData, earlyDataHeaderName } = transport;
  switch (type) {
    case 'ws': {
      const hasHostHeader = Object.keys(headers ?? {}).some((name) => name.toLowerCase() === 'host');
      const [pathname, query] = path?.split(/\?(.*)/s) ?? [];
      const params = query?.split('&') ?? [];
      const earlyData = params.find((param) => /^ed=\d+$/.test(param));
      const querySize = earlyData ? Number(earlyData.slice(3)) : 0;
      const explicitSize = maxEarlyData !== undefined && Number.isSafeInteger(maxEarlyData) && maxEarlyData > 0
        ? maxEarlyData : 0;
      const size = explicitSize || (Number.isSafeInteger(querySize) && querySize > 0 ? querySize : 0);
      const fromQuery = !explicitSize && size > 0;
      const remaining = params.filter((param) => !/^ed=/.test(param)).join('&');
      return defined({
        type, path: fromQuery ? (pathname || '/') + (remaining ? '?' + remaining : '') : path,
        headers: host && !hasHostHeader ? { ...headers, Host: host } : headers,
        ...(size > 0 && {
          max_early_data: size,
          early_data_header_name: earlyDataHeaderName || 'Sec-WebSocket-Protocol',
        }),
      });
    }
    case 'grpc':
      return defined({ type, service_name: serviceName ?? path, idle_timeout: '15s', ping_timeout: '15s' });
    case 'http':
      return defined({ type, path, host: host?.split(',').map((name) => name.trim()).filter(Boolean), headers });
    case 'httpupgrade':
      return defined({
        type, path,
        host: host || Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'host')?.[1],
        headers: headers && Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'host')),
      });
  }
}

/** Builds a sing-box 1.11 outbound. Modern WireGuard uses an endpoint instead. */
export function buildOutboundFromNode(
  input: ProxyNode,
  tag = 'proxy',
  defaults?: Pick<AppSettings, 'hysteria2DefaultUpMbps' | 'hysteria2DefaultDownMbps'>,
  schema?: SingBoxConfigOptions['schema'],
): Record<string, unknown> {
  const node = normalizeNodeOptions(input);
  const modern = schema === 'modern';
  const base = { type: node.protocol, tag, server: node.server, server_port: node.port };
  const tls = buildTls(node.tls, modern);
  const transport = buildTransport(node.transport);
  switch (node.protocol) {
    case 'vless':
      if (node.flow && node.flow !== 'xtls-rprx-vision') {
        throw new Error('This VLESS flow is unsupported by sing-box');
      }
      if (node.encryption && node.encryption !== 'none') {
        throw new Error('This VLESS encryption mode is unsupported by sing-box');
      }
      return defined({ ...base, uuid: node.uuid, flow: node.flow, packet_encoding: 'xudp', tls, transport });
    case 'vmess': {
      const header = node.transportHeaderType?.trim().toLowerCase();
      const headerHttp = (!node.transport || node.transport.type === 'tcp') && header === 'http';
      if ((!node.transport || node.transport.type === 'tcp')
        && header && header !== 'none' && !headerHttp) {
        throw new Error('This VMess TCP header type is unsupported by sing-box');
      }
      const security = node.security?.trim().toLowerCase() ?? '';
      return defined({
        ...base, uuid: node.uuid, alter_id: node.alterId ?? 0, packet_encoding: 'xudp',
        security: ['auto', 'none', 'zero', 'aes-128-gcm', 'chacha20-poly1305', 'aes-128-ctr'].includes(security) ? security : 'auto',
        tls, transport: headerHttp ? buildTransport({ ...node.transport, type: 'http' }) : transport,
      });
    }
    case 'trojan':
      return defined({ ...base, password: node.password, tls: node.tls ? tls : { enabled: true }, transport });
    case 'shadowsocks':
      return defined({
        ...base, method: node.method, password: node.password,
        plugin: node.plugin === 'obfs' ? 'obfs-local' : node.plugin, plugin_opts: node.pluginOpts,
      });
    case 'hysteria2':
      if (node.obfs) {
        if (!modern && node.obfs !== 'salamander') {
          throw new Error(`Hysteria2 obfs "${node.obfs}" requires sing-box 1.12 or newer`);
        }
        if (modern && !['salamander', 'gecko'].includes(node.obfs)) {
          throw new Error(`Unsupported Hysteria2 obfs type "${node.obfs}"`);
        }
      }
      return defined({
        ...base,
        password: node.password,
        obfs: node.obfs ? defined({ type: node.obfs, password: node.obfsPassword }) : undefined,
        up_mbps: hysteriaBandwidth(node.upMbps, defaults?.hysteria2DefaultUpMbps),
        down_mbps: hysteriaBandwidth(node.downMbps, defaults?.hysteria2DefaultDownMbps),
        tls: tls ?? { enabled: true },
      });
    case 'tuic':
      return defined({
        ...base, uuid: node.uuid, password: node.password,
        congestion_control: node.congestionControl || 'bbr', udp_relay_mode: node.udpRelayMode || 'native',
        zero_rtt_handshake: node.zeroRttHandshake, tls: tls ?? { enabled: true },
      });
    case 'wireguard':
      if (node.persistentKeepaliveInterval) {
        throw new Error('WireGuard persistent keepalive requires an endpoint configuration');
      }
      return defined({
        type: node.protocol, tag, private_key: node.privateKey, local_address: node.localAddress, mtu: node.mtu,
        ...(node.allowedIps
          ? { peers: [defined({
            server: node.server, server_port: node.port, public_key: node.peerPublicKey,
            pre_shared_key: node.preSharedKey, allowed_ips: node.allowedIps, reserved: node.reserved,
          })] }
          : {
            server: node.server, server_port: node.port, peer_public_key: node.peerPublicKey,
            pre_shared_key: node.preSharedKey, reserved: node.reserved,
          }),
      });
    case 'socks':
      return defined({ ...base, username: node.username, password: node.password, version: node.version ?? '5' });
    case 'http':
      return defined({ ...base, username: node.username, password: node.password, tls });
  }
}

export function buildWireGuardEndpoint(
  node: Extract<ProxyNode, { protocol: 'wireguard' }>,
  tag: string,
): Record<string, unknown> {
  return defined({
    type: 'wireguard',
    tag,
    private_key: node.privateKey,
    address: node.localAddress,
    mtu: node.mtu,
    peers: [defined({
      address: node.server,
      port: node.port,
      public_key: node.peerPublicKey,
      pre_shared_key: node.preSharedKey,
      allowed_ips: node.allowedIps ?? ['0.0.0.0/0', '::/0'],
      persistent_keepalive_interval: node.persistentKeepaliveInterval,
      reserved: node.reserved,
    })],
  });
}
