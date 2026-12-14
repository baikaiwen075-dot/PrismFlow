import type { NodeMetrics, ProxyNode, ProxyProtocol, TlsSettings, TransportSettings } from '../types.js';
import { normalizeNodeOptions } from './node-options.js';

export interface NodeFilterOptions {
  groupId?: string;
  query?: string;
  protocol?: ProxyProtocol;
  includeRegex?: string | RegExp;
  excludeRegex?: string | RegExp;
}

export type NodeSortKey = 'name' | 'protocol' | 'tcping' | 'realDelay' | 'speed' | 'createdAt';
export type SortDirection = 'asc' | 'desc';

function credentials(node: ProxyNode): unknown[] {
  switch (node.protocol) {
    case 'vless':
      return [node.uuid, node.flow ?? '', node.encryption ?? 'none'];
    case 'vmess':
      return [node.uuid, node.alterId ?? 0, node.security ?? 'auto', node.transportHeaderType ?? 'none'];
    case 'trojan':
      return [node.password];
    case 'shadowsocks':
      return [node.method, node.password, node.plugin ?? '', node.pluginOpts ?? ''];
    case 'hysteria2':
      return [node.password, node.obfs ?? '', node.obfsPassword ?? '', node.upMbps ?? 0, node.downMbps ?? 0];
    case 'tuic':
      return [node.uuid, node.password, node.congestionControl ?? '', node.udpRelayMode ?? '', node.zeroRttHandshake ?? false];
    case 'wireguard':
      return [
        node.privateKey, node.peerPublicKey, node.localAddress, node.preSharedKey ?? '',
        node.reserved ?? [], node.mtu, node.allowedIps, node.persistentKeepaliveInterval ?? 0,
      ];
    case 'socks':
      return [node.username ?? '', node.password ?? '', node.version ?? '5'];
    case 'http':
      return [node.username ?? '', node.password ?? ''];
  }
}

function tlsKey(tls?: TlsSettings): unknown[] {
  if (!tls?.enabled) return [];
  return [
    tls.serverName?.toLowerCase() ?? '',
    tls.insecure ?? false,
    tls.alpn ?? [],
    tls.fingerprint ?? '',
    tls.reality?.publicKey ?? '',
    tls.reality?.shortId ?? '',
    tls.disableSni ?? false,
  ];
}

function transportKey(transport?: TransportSettings): unknown[] {
  if (!transport || transport.type === 'tcp') return [];
  const headers = Object.entries(transport.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]);
  let host = transport.host ?? '';
  if (transport.type === 'ws' && host) {
    if (!headers.some(([name]) => name === 'host')) headers.push(['host', host]);
    host = '';
  }
  headers.sort(([left], [right]) => left.localeCompare(right));
  return [transport.type, transport.path ?? '', host, transport.serviceName ?? '', headers];
}

function validMetric(value?: number | null): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

function compareMetric(left: number | null | undefined, right: number | null | undefined, order: number): number {
  if (!validMetric(left)) return validMetric(right) ? 1 : 0;
  if (!validMetric(right)) return -1;
  return (left - right) * order;
}

function successfulTestCount(metrics?: NodeMetrics): number {
  return [metrics?.realDelayMs, metrics?.tcpingMs, metrics?.speedMbps].filter(validMetric).length;
}

function compareDuplicate(left: ProxyNode, right: ProxyNode): number {
  return successfulTestCount(right.metrics) - successfulTestCount(left.metrics)
    || compareMetric(left.metrics?.realDelayMs, right.metrics?.realDelayMs, 1)
    || compareMetric(left.metrics?.tcpingMs, right.metrics?.tcpingMs, 1)
    || compareMetric(left.metrics?.speedMbps, right.metrics?.speedMbps, -1)
    || right.updatedAt - left.updatedAt
    || right.createdAt - left.createdAt;
}

export function deduplicateNodes(nodes: readonly ProxyNode[]): ProxyNode[] {
  const unique = new Map<string, ProxyNode>();
  for (const input of nodes) {
    const node = normalizeNodeOptions(input);
    const key = JSON.stringify([
      node.protocol,
      node.server.replace(/^\[(.*)\]$/, '$1').toLowerCase(),
      node.port,
      credentials(node),
      tlsKey(node.tls),
      transportKey(node.transport),
    ]);
    const existing = unique.get(key);
    if (!existing || compareDuplicate(node, existing) < 0) unique.set(key, node);
  }
  return [...unique.values()];
}

function compileRegex(pattern?: string | RegExp): RegExp | undefined {
  if (!pattern) return undefined;
  try {
    return new RegExp(pattern);
  } catch {
    return undefined;
  }
}

function matchesRegex(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(value);
}

export function filterNodes(nodes: readonly ProxyNode[], options: NodeFilterOptions = {}): ProxyNode[] {
  const { groupId, protocol } = options;
  const query = options.query?.trim().toLowerCase();
  const include = compileRegex(options.includeRegex);
  const exclude = compileRegex(options.excludeRegex);

  return nodes.filter((node) => (
    (groupId === undefined || node.groupId === groupId)
    && (protocol === undefined || node.protocol === protocol)
    && (!query || [node.name, node.protocol, `${node.server}:${node.port}`].some((value) => value.toLowerCase().includes(query)))
    && (!include || matchesRegex(include, node.name))
    && (!exclude || !matchesRegex(exclude, node.name))
  ));
}

export function sortNodes(
  nodes: readonly ProxyNode[],
  sortBy: NodeSortKey,
  direction: SortDirection = 'asc',
): ProxyNode[] {
  const order = direction === 'asc' ? 1 : -1;
  return [...nodes].sort((left, right) => {
    switch (sortBy) {
      case 'name':
      case 'protocol':
        return left[sortBy].localeCompare(right[sortBy]) * order;
      case 'createdAt':
        return (left.createdAt - right.createdAt) * order;
      case 'tcping':
        return compareMetric(left.metrics?.tcpingMs, right.metrics?.tcpingMs, order);
      case 'realDelay':
        return compareMetric(left.metrics?.realDelayMs, right.metrics?.realDelayMs, order);
      case 'speed':
        return compareMetric(left.metrics?.speedMbps, right.metrics?.speedMbps, order);
    }
  });
}

export function isUdpOnlyProtocol(protocol: ProxyProtocol): boolean {
  return protocol === 'hysteria2' || protocol === 'tuic' || protocol === 'wireguard';
}

export function removeInvalidNodes(nodes: readonly ProxyNode[]): ProxyNode[] {
  return nodes.filter(({ metrics, protocol }) => {
    const delayFailed = (metrics?.realDelayMs ?? 0) < 0;
    const tcpingFailed = (metrics?.tcpingMs ?? 0) < 0;
    return !delayFailed && (isUdpOnlyProtocol(protocol) || !tcpingFailed);
  });
}
