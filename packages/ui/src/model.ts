import { MANUAL_GROUP_ID, parseProxyUri, serializeProxyUri, type NodeTestResult, type ProxyNode,
  type ProxyProtocol, type RoutingRule, type TrafficTick } from '@prismflow/core'

export const protocols = ['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2', 'tuic', 'wireguard', 'socks', 'http'] as const satisfies readonly ProxyProtocol[]
export const routingModes = ['rule', 'global', 'direct'] as const
export const ruleActions = ['proxy', 'direct', 'block'] as const
export const matchTypes = ['domain', 'domain_suffix', 'domain_keyword', 'ip_cidr', 'process_name', 'port'] as const
export const emptyTraffic: TrafficTick = { upBps: 0, downBps: 0, upTotal: 0, downTotal: 0 }
export const id = () => globalThis.crypto.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2)

export function groupName(group: { id: string; name: string }, manual: string) {
  return group.id === MANUAL_GROUP_ID && (!group.name || group.name === 'Manual') ? manual : group.name
}

export function destinationHost(destination: string) {
  if (destination.startsWith('[')) return destination.slice(1, destination.indexOf(']'))
  return destination.split(':').length === 2 ? destination.split(':')[0] : destination
}

export function ipPrefix(host: string) {
  const address = host.replace(/^\[|\]$/g, '')
  if (/^\d+(\.\d+){3}$/.test(address) && address.split('.').every((octet) => Number(octet) <= 255)) return 32
  if (address.includes(':')) {
    try { new URL('http://[' + address + ']/'); return 128 } catch { return undefined }
  }
  return undefined
}

export function validRuleValues(values: string[], type: RoutingRule['matchType']) {
  return values.length > 0 && values.every((value) => {
    if (type === 'port') {
      const range = /^(\d+)(?:\s*[-:]\s*(\d+))?$/.exec(value)
      if (!range) return false
      const start = Number(range[1])
      const end = Number(range[2] ?? range[1])
      return start >= 1 && start <= end && end <= 65535
    }
    if (type === 'ip_cidr') {
      const [address, prefix, extra] = value.split('/')
      const max = ipPrefix(address)
      return max !== undefined && extra === undefined && /^\d+$/.test(prefix ?? '') && Number(prefix) <= max
    }
    if (type === 'process_name') return true
    return !/[\s:/\\@#?*]/.test(value)
  })
}

export function validHttpUrl(value: string) {
  try { return ['https:', 'http:'].includes(new URL(value).protocol) } catch { return false }
}

export function testedMetrics(result: NodeTestResult) {
  const lastTestedAt = Date.now()
  if (result.kind === 'speed') {
    return { lastTestedAt, speedMbps: result.error || !Number.isFinite(result.bytesPerSecond) || result.bytesPerSecond < 0
      ? -1 : result.bytesPerSecond * 8 / 1_000_000 }
  }
  const latency = result.error || !Number.isFinite(result.latencyMs) || result.latencyMs < 0 ? -1 : result.latencyMs
  return result.kind === 'tcping' ? { lastTestedAt, tcpingMs: result.unsupported ? null : latency } : { lastTestedAt, realDelayMs: latency }
}

export function validateNode(node: ProxyNode) {
  return parseProxyUri(serializeProxyUri(node), node.groupId) !== null
}
