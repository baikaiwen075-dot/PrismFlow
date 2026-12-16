import { createDefaultSettings, createInitialState, isScenario, isValidGithubRepo, isValidHttpsUrl, isValidRuleSetUrl, MANUAL_GROUP_ID, normalizePersistedState, type AppSettings, type NativePlatform, type PersistedState, type ProxyNode,
  type RoutingRule, type SubscriptionGroup } from '@prismflow/core'
import { matchTypes, protocols, routingModes, ruleActions, validHttpUrl, validateNode, validRuleValues } from './model'

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('record')
  return value as Record<string, unknown>
}

function assert(condition: unknown): asserts condition {
  if (!condition) throw new Error('backup')
}

const text = (value: unknown): value is string => typeof value === 'string'
const numeric = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const flag = (value: unknown): value is boolean => typeof value === 'boolean'
const list = (value: unknown): value is string[] => Array.isArray(value) && value.every(text)
const oneOf = (value: unknown, options: readonly string[]) => text(value) && options.includes(value)
const optional = (value: unknown, predicate: (value: unknown) => boolean) => value === undefined || predicate(value)

export function validProbeUrl(value: string) {
  const authority = /^https?:\/\/([^/?#\\]+)/i.exec(value)?.[1]
  if (!authority || authority.includes('@') || /[\\\u0000-\u001f\u007f]/.test(value)) return false
  try {
    const url = new URL(value)
    return !url.username && !url.password
  } catch { return false }
}

export function validWebDavPath(path: string) {
  try {
    const segments = path.split(/[\/\\]+/).filter(Boolean).map(decodeURIComponent)
    return segments.some((part) => part !== '.') && segments.every((part) =>
      part !== '..' && !/[\/\\\u0000-\u001f\u007f]/.test(part))
  } catch { return false }
}

export const validMirrorPrefix = (value: string | undefined) =>
  value === undefined || value === '' || (isValidHttpsUrl(value) && !value.includes('#'))

export const validUrlTestInterval = (value: string | undefined) =>
  value === undefined || (/^(?:\d+(?:\.\d+)?(?:ms|us|µs|μs|ns|s|m|h))+$/.test(value) && /[1-9]/.test(value))

export function validSettings(settings: AppSettings) {
  const { mixedPort, clashApiPort, tunMtu, androidTunMtu, hysteria2DefaultUpMbps, hysteria2DefaultDownMbps,
    delayTestTimeoutMs, delayTestConcurrency, speedTestTimeoutMs, speedTestConcurrency } = settings
  const positive = [mixedPort, clashApiPort, tunMtu, delayTestTimeoutMs, delayTestConcurrency, speedTestTimeoutMs, speedTestConcurrency]
  const validBandwidth = (value: unknown) => numeric(value) && Number.isInteger(value) && value >= 0
  return positive.every((value) => Number.isSafeInteger(value) && value > 0)
    && mixedPort <= 65535 && clashApiPort <= 65535 && mixedPort !== clashApiPort && tunMtu <= 65535
    && optional(androidTunMtu, (value) => numeric(value) && Number.isInteger(value) && value >= 576 && value <= 65535)
    && optional(hysteria2DefaultUpMbps, validBandwidth) && optional(hysteria2DefaultDownMbps, validBandwidth)
    && !!settings.dnsRemote.trim() && !!settings.dnsDirect.trim()
    && validHttpUrl(settings.delayTestUrl) && validHttpUrl(settings.speedTestUrl)
    && (settings.updateRepo === undefined || settings.updateRepo === '' || isValidGithubRepo(settings.updateRepo))
    && validMirrorPrefix(settings.ruleSetMirrorPrefix) && validUrlTestInterval(settings.ruleSetUrlTestInterval)
    && (!settings.webdavSync.enabled || validHttpUrl(settings.webdavSync.endpoint))
}

function readSettings(input: unknown): AppSettings {
  const data = record(input)
  const defaults = createDefaultSettings()
  const values = Object.fromEntries(Object.entries(defaults).map(([key, value]) => {
    const entry = data[key] ?? value
    assert(typeof entry === typeof value)
    return [key, entry]
  }))
  const app = record(values.perAppProxy)
  assert(oneOf(app.mode, ['all', 'include', 'exclude']) && list(app.packages))
  const webdav = record(values.webdavSync)
  const { enabled, endpoint = '', username = '', remotePath } = webdav
  const validTimestamp = (value: unknown) => numeric(value) && value >= 0 && value <= 8.64e15
  assert(flag(enabled) && text(endpoint) && text(username) && text(remotePath))
  const backupPath = remotePath.trim() || defaults.webdavSync.remotePath
  assert((endpoint === '' || validProbeUrl(endpoint)) && !username.includes(':') && validWebDavPath(backupPath)
    && optional(webdav.password, text) && (webdav.lastSyncedAt === null || optional(webdav.lastSyncedAt, validTimestamp)))
  const srsUrls = (value: unknown) => list(value) && value.every(isValidRuleSetUrl)
  const probeUrls = (value: unknown) => list(value) && value.every(validProbeUrl)
  assert(oneOf(values.routingMode, routingModes) && oneOf(values.theme, ['dark', 'light', 'system'])
    && oneOf(values.language, ['zh-CN', 'en-US']) && oneOf(values.systemProxyMode, ['clear', 'set', 'keep'])
    && oneOf(values.ruleSetSource, ['sagernet', 'metacubex', 'jsdelivr'])
    && oneOf(values.ruleSetUpdateInterval, ['1d', '3d', '7d'])
    && optional(data.customDelayTestUrls, probeUrls) && optional(data.customSpeedTestUrls, probeUrls)
    && oneOf(values.tunStack, ['system', 'mixed', 'gvisor']) && optional(data.chinaRuleSetUrls, srsUrls) && optional(data.adRuleSetUrls, srsUrls)
    && optional(data.updateRepo, text) && optional(data.ruleSetMirrorPrefix, text) && optional(data.ruleSetUrlTestInterval, text))
  const result = { ...values, perAppProxy: { mode: app.mode, packages: app.packages },
    webdavSync: { enabled, endpoint, username, remotePath: backupPath,
      password: webdav.password, lastSyncedAt: webdav.lastSyncedAt },
    chinaRuleSetUrls: data.chinaRuleSetUrls, adRuleSetUrls: data.adRuleSetUrls,
    customDelayTestUrls: data.customDelayTestUrls, customSpeedTestUrls: data.customSpeedTestUrls,
    updateRepo: data.updateRepo, ruleSetMirrorPrefix: data.ruleSetMirrorPrefix } as AppSettings
  assert(validSettings(result))
  return result
}

function readGroup(value: unknown): SubscriptionGroup {
  const group = record(value)
  assert(text(group.id) && group.id && text(group.name) && group.name && flag(group.enabled)
    && numeric(group.autoUpdateIntervalHours) && group.autoUpdateIntervalHours >= 0
    && (group.lastUpdatedAt === null || (numeric(group.lastUpdatedAt) && Math.abs(group.lastUpdatedAt) <= 8.64e15))
    && optional(group.url, (value) => text(value) && validHttpUrl(value))
    && [group.userAgent, group.filterRegex, group.excludeRegex].every((value) => optional(value, text)))
  for (const regex of [group.filterRegex, group.excludeRegex]) if (text(regex)) new RegExp(regex)
  if (group.usage !== undefined) {
    const usage = record(group.usage)
    assert([usage.upload, usage.download, usage.total, usage.expire].every((value) => numeric(value) && value >= 0)
      && Number(usage.expire) * 1000 <= 8.64e15)
  }
  return group as unknown as SubscriptionGroup
}

function readNode(value: unknown): ProxyNode {
  const node = record(value)
  assert(text(node.id) && node.id && text(node.name) && node.name && text(node.groupId)
    && text(node.server) && numeric(node.port) && Number.isInteger(node.port) && node.port >= 1 && node.port <= 65535
    && numeric(node.createdAt) && numeric(node.updatedAt) && oneOf(node.protocol, protocols))
  const credentialKeys = ['uuid', 'flow', 'encryption', 'security', 'transportHeaderType', 'method', 'password',
    'plugin', 'pluginOpts', 'obfs', 'obfsPassword', 'congestionControl', 'udpRelayMode', 'privateKey', 'peerPublicKey',
    'preSharedKey', 'username', 'rawUri']
  assert(credentialKeys.every((key) => optional(node[key], text))
    && ['alterId', 'upMbps', 'downMbps', 'mtu', 'persistentKeepaliveInterval'].every((key) => optional(node[key], numeric))
    && optional(node.zeroRttHandshake, flag) && optional(node.version, (value) => oneOf(value, ['4', '4a', '5']))
    && optional(node.localAddress, list) && optional(node.allowedIps, list)
    && optional(node.reserved, (value) => Array.isArray(value)
      && value.length === 3 && value.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)))
  if (node.protocol === 'wireguard') assert(text(node.privateKey) && text(node.peerPublicKey) && list(node.localAddress))
  if (node.protocol === 'trojan' || node.protocol === 'tuic' || node.protocol === 'hysteria2' || node.protocol === 'shadowsocks') assert(text(node.password))
  if (node.protocol === 'shadowsocks') assert(text(node.method))
  if (node.protocol === 'vless' || node.protocol === 'vmess' || node.protocol === 'tuic') assert(text(node.uuid))
  if (node.tls !== undefined) {
    const tls = record(node.tls)
    assert(flag(tls.enabled) && optional(tls.serverName, text) && optional(tls.alpn, list)
      && optional(tls.insecure, flag) && optional(tls.disableSni, flag) && optional(tls.fingerprint, text))
    if (tls.reality !== undefined) {
      const reality = record(tls.reality)
      assert(text(reality.publicKey) && optional(reality.shortId, text))
    }
  }
  if (node.transport !== undefined) {
    const transport = record(node.transport)
    assert(oneOf(transport.type, ['tcp', 'ws', 'grpc', 'http', 'httpupgrade'])
      && [transport.path, transport.host, transport.serviceName].every((value) => optional(value, text)))
    if (transport.headers !== undefined) assert(Object.values(record(transport.headers)).every(text))
  }
  if (node.metrics !== undefined) {
    const metrics = record(node.metrics)
    assert([metrics.tcpingMs, metrics.realDelayMs, metrics.speedMbps].every((value) => value === null || optional(value, numeric))
      && optional(metrics.lastTestedAt, numeric))
  }
  const result = node as unknown as ProxyNode
  assert(validateNode(result))
  return result
}

function readRule(value: unknown): RoutingRule {
  const rule = record(value)
  assert(text(rule.id) && rule.id && text(rule.name) && rule.name && flag(rule.enabled) && numeric(rule.priority)
    && oneOf(rule.matchType, matchTypes) && list(rule.values) && oneOf(rule.action, ruleActions)
    && optional(rule.targetNodeId, text) && optional(rule.targetGroupId, text))
  const result = rule as unknown as RoutingRule
  assert(validRuleValues(result.values, result.matchType))
  return result
}

export function parseBackup(json: string): PersistedState {
  const data = record(JSON.parse(json))
  assert(Array.isArray(data.nodes) && Array.isArray(data.groups) && Array.isArray(data.rules))
  const nodes = data.nodes.map(readNode)
  const rules = data.rules.map(readRule)
  const groups = data.groups.map(readGroup)
  if (!groups.some(({ id }) => id === MANUAL_GROUP_ID)) groups.unshift(createInitialState().groups[0])
  const groupIds = new Set(groups.map(({ id }) => id))
  const nodeIds = new Set(nodes.map(({ id }) => id))
  assert(groupIds.size === groups.length && nodeIds.size === nodes.length && new Set(rules.map(({ id }) => id)).size === rules.length
    && nodes.every(({ groupId }) => groupIds.has(groupId)))
  assert(data.scenarios === undefined || (Array.isArray(data.scenarios) && data.scenarios.every(isScenario)))
  const state = normalizePersistedState({ nodes, groups, rules, settings: readSettings(data.settings), scenarios: data.scenarios, routingPresetVersion: data.routingPresetVersion,
    activeNodeId: text(data.activeNodeId) && nodeIds.has(data.activeNodeId) ? data.activeNodeId : null })
  if (Array.isArray(data.scenarios)) {
    const scenarios = state.scenarios ?? []
    assert(new Set(scenarios.map(({ id }) => id)).size === scenarios.length
      && scenarios.every(({ ruleSetUrls }) => ruleSetUrls.every(isValidRuleSetUrl)))
  }
  return state
}

export function mergeRestoredState(current: PersistedState, incoming: PersistedState, platform?: NativePlatform | 'browser'): PersistedState {
  // Other platforms may export the default policy without ever configuring Android apps.
  const local = current.settings.perAppProxy
  const restored = incoming.settings.perAppProxy
  if (platform !== 'android' || restored.mode !== 'all' || restored.packages.length > 0
    || (local.mode === 'all' && local.packages.length === 0)) return incoming

  return {
    ...incoming,
    settings: { ...incoming.settings, perAppProxy: { mode: local.mode, packages: [...local.packages] } },
  }
}

export function exportBackup(state: PersistedState, sanitized: boolean) {
  if (!sanitized) return state
  const { settings } = state

  const clean = createInitialState()
  clean.settings = {
    ...clean.settings,
    theme: settings.theme, language: settings.language,
    mixedPort: settings.mixedPort, clashApiPort: settings.clashApiPort, allowLan: settings.allowLan,
    routingMode: settings.routingMode, bypassLan: settings.bypassLan, bypassChina: settings.bypassChina, blockAds: settings.blockAds,
    blockWebRtcStun: settings.blockWebRtcStun, blockQuic: settings.blockQuic ?? true,
    ruleSetSource: settings.ruleSetSource, ruleSetUpdateInterval: settings.ruleSetUpdateInterval,
    tunEnabled: settings.tunEnabled, tunStack: settings.tunStack, tunMtu: settings.tunMtu, systemProxyMode: settings.systemProxyMode,
    androidTunMtu: settings.androidTunMtu ?? clean.settings.androidTunMtu,
    ipv6Enabled: settings.ipv6Enabled ?? false,
    hysteria2DefaultUpMbps: settings.hysteria2DefaultUpMbps ?? clean.settings.hysteria2DefaultUpMbps,
    hysteria2DefaultDownMbps: settings.hysteria2DefaultDownMbps ?? clean.settings.hysteria2DefaultDownMbps,
    delayTestTimeoutMs: settings.delayTestTimeoutMs, delayTestConcurrency: settings.delayTestConcurrency,
    speedTestTimeoutMs: settings.speedTestTimeoutMs, speedTestConcurrency: settings.speedTestConcurrency,
  }
  const { enabled, remotePath } = clean.settings.webdavSync
  return { ...clean, settings: { ...clean.settings, webdavSync: { enabled, remotePath } } }
}

function uniqueIds<T extends { id: string }>(entries: T[]): T[] {
  const seen = new Set<string>()
  return entries.filter(({ id }) => {
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

export function repairState(state: PersistedState): PersistedState {
  const normalized = normalizePersistedState({
    ...state, nodes: uniqueIds(state.nodes), groups: uniqueIds(state.groups), rules: uniqueIds(state.rules),
    scenarios: state.scenarios && uniqueIds(state.scenarios),
  })
  const nodeIds = new Set(normalized.nodes.map(({ id }) => id))
  const groupIds = new Set(normalized.groups.map(({ id }) => id))
  return {
    ...normalized,
    activeNodeId: normalized.activeNodeId && nodeIds.has(normalized.activeNodeId) ? normalized.activeNodeId : null,
    rules: normalized.rules.map((rule) => ({
      ...rule,
      targetNodeId: rule.targetNodeId && nodeIds.has(rule.targetNodeId) ? rule.targetNodeId : undefined,
      targetGroupId: rule.targetGroupId && groupIds.has(rule.targetGroupId) ? rule.targetGroupId : undefined,
    })),
    scenarios: normalized.scenarios?.map((scenario) => {
      const { target } = scenario
      if ((target.type === 'node' && !nodeIds.has(target.nodeId)) || (target.type === 'group' && !groupIds.has(target.groupId))) {
        return { ...scenario, target: { type: 'proxy' } }
      }
      return scenario
    }),
  }
}
