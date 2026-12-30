import type { SingBoxConfigOptions } from '../types.js';
import { CHINA_DIRECT_FALLBACK_DOMAINS } from '../defaults.js';

const FAKE_IP_V4_RANGE = { inet4_range: '198.18.0.0/15' } as const;
const FAKE_IP_DUAL_RANGES = { inet4_range: '198.18.0.0/15', inet6_range: '2001:2::/48' } as const;
export const LAN_DOMAINS = { domain: ['localhost'], domain_suffix: ['.localhost', '.local', '.lan', '.home.arpa'] };
export function directDnsResolver(ipv6Enabled = false) {
  return { server: 'dns-direct', strategy: ipv6Enabled ? 'prefer_ipv4' : 'ipv4_only' } as const;
}
export const DIRECT_DNS_RESOLVER = directDnsResolver(false);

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

/** Avoid bootstrapping probe DNS through the system resolver or TUN's port 53 interception. */
export function buildProbeDirectDnsServer(
  dnsDirect: string | undefined,
  modern: boolean,
  directTag = 'probe-direct',
): Record<string, unknown> | undefined {
  const trimmed = dnsDirect?.trim();
  if (!trimmed || trimmed === 'local') return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!['https:', 'tls:', 'quic:', 'h3:'].includes(url.protocol) || url.port === '53') return undefined;

  // URL normalizes abbreviated, octal and hexadecimal IPv4 hosts for HTTPS.
  // Validate the original spelling too, since legacy cores receive it verbatim.
  const host = /^[^:]+:\/\/(\[[\da-f:.]+\]|[\d.]+)(?::\d+)?(?:[/?#]|$)/i.exec(trimmed)?.[1];
  if (!host) return undefined;
  if (!(url.hostname.startsWith('[') && url.hostname.endsWith(']'))) {
    const parts = host.split('.');
    if (host !== url.hostname || parts.length !== 4 ||
        !parts.every((part) => /^\d+$/.test(part) && Number(part) <= 255 && String(Number(part)) === part)) {
      return undefined;
    }
  }
  return modern
    ? dnsServer(trimmed, 'dns-direct', 'dns-local', true, false)
    : { address: trimmed, tag: 'dns-direct', detour: directTag };
}

export function buildDnsConfig(
  { node, settings, schema, hotSwitch }: SingBoxConfigOptions,
  chinaDnsTags: string[],
  splitDnsRules: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const modern = schema === 'modern';
  const directMode = settings.routingMode === 'direct';
  const ipv6Enabled = settings.ipv6Enabled === true;
  const strategy = ipv6Enabled ? 'prefer_ipv4' : 'ipv4_only';
  const fakeIpRanges = ipv6Enabled ? FAKE_IP_DUAL_RANGES : FAKE_IP_V4_RANGE;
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
  if (!ipv6Enabled) {
    if (modern) {
      rules.push({ query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' });
    } else {
      servers.push({ address: 'rcode://success', tag: 'dns-no-aaaa' });
      rules.push({ query_type: ['AAAA'], action: 'route', server: 'dns-no-aaaa' });
    }
  }
  if (hotSwitch === true && !directMode) {
    rules.push({ clash_mode: 'Direct', action: 'route', server: 'dns-direct' });
    if (!settings.fakeIpEnabled) rules.push({ clash_mode: 'Global', action: 'route', server: 'dns-remote' });
  }
  if (settings.routingMode === 'rule' && settings.bypassChina) {
    // With FakeIP, Global must fall through to the fake address server or DNS final.
    const split = hotSwitch === true && settings.fakeIpEnabled ? { clash_mode: 'Rule' } : undefined;
    rules.push(...(split ? splitDnsRules.map((rule) => ({ ...split, ...rule })) : splitDnsRules));
    rules.push({ ...split, domain_suffix: CHINA_DIRECT_FALLBACK_DOMAINS, action: 'route', server: 'dns-direct' });
    if (chinaDnsTags.length) rules.push({ ...split, rule_set: chinaDnsTags, action: 'route', server: 'dns-direct' });
  }
  if (settings.fakeIpEnabled) {
    servers.push(modern
      ? { type: 'fakeip', tag: 'dns-fakeip', ...fakeIpRanges }
      : { address: 'fakeip', tag: 'dns-fakeip' });
    rules.push({ query_type: ipv6Enabled ? ['A', 'AAAA'] : ['A'], action: 'route', server: 'dns-fakeip' });
  }
  return {
    servers,
    rules,
    final: directMode ? 'dns-direct' : 'dns-remote',
    independent_cache: true,
    strategy,
    reverse_mapping: true,
    ...(!modern && settings.fakeIpEnabled ? { fakeip: { enabled: true, ...fakeIpRanges } } : {}),
  };
}
