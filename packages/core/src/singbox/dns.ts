import type { SingBoxConfigOptions } from '../types.js';
import { CHINA_DIRECT_FALLBACK_DOMAINS } from '../defaults.js';

const FAKE_IP_RANGES = { inet4_range: '198.18.0.0/15', inet6_range: '2001:2::/48' };
export const LAN_DOMAINS = { domain: ['localhost'], domain_suffix: ['.localhost', '.local', '.lan', '.home.arpa'] };
export const DIRECT_DNS_RESOLVER = { server: 'dns-direct', strategy: 'prefer_ipv4' } as const;

function parseServerAddress(address: string): URL {
  if (address.includes('://')) return new URL(address);
  const host = address.split(':').length > 2 && !address.startsWith('[') ? `[${address}]` : address;
  return new URL(`udp://${host}`);
}

function dnsServer(
  address: string, tag: string, resolver: string, modern: boolean, throughProxy: boolean, tcpOnlyProxy = false,
): Record<string, unknown> {
  const input = address.trim();
  if (input === 'local') return modern ? { type: 'local', tag } : { address: input, tag, detour: 'direct' };
  const url = parseServerAddress(input);
  let scheme = url.protocol.slice(0, -1);
  if (throughProxy && tcpOnlyProxy) {
    if (!input.includes('://') || scheme === 'udp') {
      scheme = 'tcp';
    } else if (scheme === 'quic' || scheme === 'h3') {
      throw new Error(`HTTP proxy outbound cannot carry ${scheme.toUpperCase()} DNS for ${tag}; use tcp://, tls://, or https://`);
    }
  }
  const server = url.hostname.replace(/^\[|\]$/g, '');
  const isHostname = !url.hostname.startsWith('[') && !/^\d+\.\d+\.\d+\.\d+$/.test(server);
  if (!modern) {
    const legacyAddress = throughProxy && tcpOnlyProxy && (!input.includes('://') || url.protocol === 'udp:')
      ? `tcp://${url.host}`
      : (!input.includes('://') && input.includes(':') ? url.toString() : input);
    return {
      address: legacyAddress,
      tag, detour: throughProxy ? 'proxy' : 'direct',
      ...(isHostname ? { address_resolver: resolver } : {}),
    };
  }
  if (scheme === 'dhcp') {
    return { type: 'dhcp', tag, ...(server === 'auto' ? {} : { interface: server }) };
  }
  if (!['udp', 'tcp', 'tls', 'quic', 'https', 'h3'].includes(scheme) || !server) {
    throw new Error(`Unsupported sing-box DNS transport for ${tag}`);
  }
  const isHttp = scheme === 'https' || scheme === 'h3';
  const hasExplicitPath = /^[^:]+:\/\/[^/?#]+\//.test(input);
  return {
    type: scheme, tag, server,
    ...(url.port ? { server_port: Number(url.port) } : {}),
    ...(isHttp && (hasExplicitPath || url.search)
      ? { path: (hasExplicitPath ? url.pathname : '/dns-query') + url.search }
      : {}),
    ...(isHostname ? { domain_resolver: resolver } : {}),
    ...(throughProxy ? { detour: 'proxy' } : {}),
  };
}

export function buildDnsConfig(
  { node, settings, schema }: SingBoxConfigOptions,
  chinaDnsTags: string[],
  aiDomains: string[],
): Record<string, unknown> {
  const modern = schema === 'modern';
  const directMode = settings.routingMode === 'direct';
  const servers = [
    dnsServer(settings.dnsRemote, 'dns-remote', 'dns-direct', modern, !directMode, node.protocol === 'http'),
    dnsServer(settings.dnsDirect, 'dns-direct', 'dns-local', modern, false),
    dnsServer('local', 'dns-local', 'dns-local', modern, false),
  ];
  const rules: Array<Record<string, unknown>> = [];
  if (!modern) rules.push({ outbound: 'any', action: 'route', server: 'dns-direct' });
  // Legacy WireGuard can resolve its peer without outbound metadata.
  if (!modern && node.protocol === 'wireguard' && /[a-z]/i.test(node.server) && !node.server.includes(':')) {
    rules.push({ domain: [node.server], action: 'route', server: 'dns-direct' });
  }
  if (settings.bypassLan) rules.push({ ...LAN_DOMAINS, action: 'route', server: 'dns-local' });
  if (settings.routingMode === 'rule' && settings.bypassChina) {
    if (aiDomains.length) rules.push({ domain_suffix: aiDomains, action: 'route', server: 'dns-remote' });
    rules.push({ domain_suffix: CHINA_DIRECT_FALLBACK_DOMAINS, action: 'route', server: 'dns-direct' });
    if (chinaDnsTags.length) rules.push({ rule_set: chinaDnsTags, action: 'route', server: 'dns-direct' });
  }
  if (settings.fakeIpEnabled) {
    servers.push(modern
      ? { type: 'fakeip', tag: 'dns-fakeip', ...FAKE_IP_RANGES }
      : { address: 'fakeip', tag: 'dns-fakeip' });
    rules.push({ query_type: ['A', 'AAAA'], action: 'route', server: 'dns-fakeip' });
  }
  return {
    servers,
    rules,
    final: directMode ? 'dns-direct' : 'dns-remote',
    independent_cache: true,
    strategy: DIRECT_DNS_RESOLVER.strategy,
    reverse_mapping: true,
    ...(!modern && settings.fakeIpEnabled ? { fakeip: { enabled: true, ...FAKE_IP_RANGES } } : {}),
  };
}
