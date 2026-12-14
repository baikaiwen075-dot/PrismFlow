import type { ProxyNode, TlsSettings, TransportSettings } from '../types.js';
import { normalizeNodeOptions } from '../utils/node-options.js';
import { encodeBase64, formatHost } from './shared.js';

function writeFields(query: URLSearchParams, fields: Record<string, string | number | boolean | undefined>): void {
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) query.set(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
  }
}

function tlsMode(tls: TlsSettings): 'none' | 'reality' | 'tls' {
  if (!tls.enabled) return 'none';
  return tls.reality ? 'reality' : 'tls';
}

function writeTls(query: URLSearchParams, tls: TlsSettings | undefined, insecureKey = 'allowInsecure'): void {
  if (!tls) return;
  writeFields(query, {
    security: tlsMode(tls), sni: tls.serverName, alpn: tls.alpn?.join(','), fp: tls.fingerprint,
    pbk: tls.reality?.publicKey, sid: tls.reality?.shortId, [insecureKey]: tls.insecure, disable_sni: tls.disableSni,
  });
}

function writeTransport(query: URLSearchParams, transport: TransportSettings | undefined): void {
  if (!transport) return;
  writeFields(query, {
    type: transport.type, path: transport.path, host: transport.host, serviceName: transport.serviceName,
    headers: transport.headers && JSON.stringify(transport.headers),
  });
}

function uriFor(node: ProxyNode, scheme: string, auth: string, query: URLSearchParams): string {
  const params = query.toString();
  const suffix = params ? `${scheme === 'ss' ? '/' : ''}?${params}` : '';
  const credentials = auth ? `${auth}@` : '';
  return `${scheme}://${credentials}${formatHost(node.server)}:${node.port}${suffix}#${encodeURIComponent(node.name)}`;
}

export function serializeProxyUri(input: ProxyNode): string {
  const node = normalizeNodeOptions(input);
  const query = new URLSearchParams();
  switch (node.protocol) {
    case 'vless':
      writeFields(query, { flow: node.flow, encryption: node.encryption });
      writeTls(query, node.tls);
      writeTransport(query, node.transport);
      return uriFor(node, 'vless', encodeURIComponent(node.uuid), query);
    case 'vmess': {
      const transport = node.transport;
      const tls = node.tls;
      const json = JSON.stringify({
        v: 2, ps: node.name, add: node.server, port: node.port, id: node.uuid, aid: node.alterId, scy: node.security,
        net: transport?.type, type: node.transportHeaderType, host: transport?.host,
        path: transport?.type === 'grpc' ? transport.serviceName ?? transport.path : transport?.path,
        headers: transport?.headers, tls: tls && tlsMode(tls), sni: tls?.serverName,
        alpn: tls?.alpn?.join(','), fp: tls?.fingerprint, insecure: tls?.insecure, disable_sni: tls?.disableSni,
        pbk: tls?.reality?.publicKey, sid: tls?.reality?.shortId,
      });
      return `vmess://${encodeBase64(json)}`;
    }
    case 'trojan':
      writeTls(query, node.tls);
      writeTransport(query, node.transport);
      return uriFor(node, 'trojan', encodeURIComponent(node.password), query);
    case 'shadowsocks': {
      if (node.plugin) query.set('plugin', node.pluginOpts === undefined ? node.plugin : `${node.plugin};${node.pluginOpts}`);
      const auth = node.method.startsWith('2022-')
        ? `${encodeURIComponent(node.method)}:${encodeURIComponent(node.password)}`
        : encodeBase64(`${node.method}:${node.password}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return uriFor(node, 'ss', auth, query);
    }
    case 'hysteria2':
      writeTls(query, node.tls, 'insecure');
      writeFields(query, { obfs: node.obfs, 'obfs-password': node.obfsPassword, upmbps: node.upMbps, downmbps: node.downMbps });
      return uriFor(node, 'hy2', encodeURIComponent(node.password), query);
    case 'tuic':
      writeTls(query, node.tls, 'allow_insecure');
      writeFields(query, {
        congestion_control: node.congestionControl, udp_relay_mode: node.udpRelayMode, zero_rtt_handshake: node.zeroRttHandshake,
      });
      return uriFor(node, 'tuic', `${encodeURIComponent(node.uuid)}:${encodeURIComponent(node.password)}`, query);
    case 'wireguard':
      writeFields(query, {
        publickey: node.peerPublicKey, psk: node.preSharedKey, address: node.localAddress.join(','),
        reserved: node.reserved?.join(','), mtu: node.mtu, allowedIPs: node.allowedIps?.join(','),
        keepalive: node.persistentKeepaliveInterval,
      });
      return uriFor(node, 'wireguard', encodeURIComponent(node.privateKey), query);
    case 'socks':
    case 'http': {
      const username = encodeURIComponent(node.username ?? '');
      const auth = node.password === undefined ? username : `${username}:${encodeURIComponent(node.password)}`;
      if (node.protocol === 'socks') return uriFor(node, `socks${node.version ?? '5'}`, auth, query);
      writeTls(query, node.tls);
      return uriFor(node, node.tls?.enabled ? 'https' : 'http', auth, query);
    }
  }
}
