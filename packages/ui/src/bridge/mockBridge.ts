import { createInitialState, isUdpOnlyProtocol, isValidGithubRepo, isValidHttpsUrl, MANUAL_GROUP_ID, normalizePersistedState, parseGithubRelease,
  parseProxyUris, type ActiveConnection, type AppSettings, type CoreStatus,
  type LogEntry, type NodeTestKind, type NodeTestResult, type PrismBridge, type ProxyNode,
  type SubscriptionGroup, type TestBatchProgress, type TrafficTick, type WebDavSyncConfig } from '@prismflow/core'
import { version as appVersion } from '../../package.json'

const storageKey = 'prismflow.browser.v2'
const versionKey = 'prismflow.browser.coreVersion'
const demoUuid = '00000000-0000-4000-8000-000000000001'
const demoGroups: SubscriptionGroup[] = [
  { id: MANUAL_GROUP_ID, name: 'Manual', enabled: true, autoUpdateIntervalHours: 0, lastUpdatedAt: null },
  { id: 'demo-sg', name: '亚太节点', enabled: true, autoUpdateIntervalHours: 0, lastUpdatedAt: null },
  { id: 'demo-us', name: '美洲节点', enabled: true, autoUpdateIntervalHours: 0, lastUpdatedAt: null },
  { id: 'demo-eu', name: '欧洲节点', enabled: true, autoUpdateIntervalHours: 0, lastUpdatedAt: null },
]

const demoLinks = [
  `vless://${demoUuid}@tokyo.example.com:443?security=tls#Tokyo%20%2F%20Demo`,
  `vmess://${demoUuid}@seoul.example.com:443?security=tls#Seoul%20%2F%20Demo`,
  'hy2://demo-only@singapore.example.com:443#Singapore%20%2F%20Demo',
  `tuic://${demoUuid}:demo-only@sydney.example.com:443#Sydney%20%2F%20Demo`,
  'trojan://demo-only@frankfurt.example.com:443#Frankfurt%20%2F%20Demo',
  'ss://aes-128-gcm:demo-only@london.example.com:8388#London%20%2F%20Demo',
  'wg://demo-private@helsinki.example.com:51820?publicKey=demo-public&address=192.0.2.2%2F32#Helsinki%20%2F%20Demo',
  'socks://socks.example.com:1080#SOCKS%20%2F%20Demo',
  'http://http.example.com:8080#HTTP%20%2F%20Demo',
].join('\n')

export const demoSubscriptionUrl = 'https://example.com/prismflow-demo'

export function createDemoNodes() {
  const groupOrder = ['demo-sg', 'demo-sg', 'demo-sg', 'demo-us', 'demo-eu', 'demo-eu', 'demo-eu', MANUAL_GROUP_ID, MANUAL_GROUP_ID]
  return parseProxyUris(demoLinks).nodes.map((node, index) => ({
    ...node,
    groupId: groupOrder[index] ?? MANUAL_GROUP_ID,
    metrics: { tcpingMs: isUdpOnlyProtocol(node.protocol) ? null : 25 + index * 38, realDelayMs: 74 + index * 48, speedMbps: 168 - index * 14 },
  }))
}

function cloneJson<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }

function delay(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(false); return }
    const timeout = window.setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve(true)
    }, ms)
    function abort() {
      window.clearTimeout(timeout)
      resolve(false)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

function webDavFile(config: WebDavSyncConfig): string {
  const endpoint = new URL(config.endpoint.trim())
  const authority = /^https?:\/\/([^/?#\\]+)/i.exec(config.endpoint.trim())?.[1]
  if (!authority || authority.includes('@') || endpoint.username || endpoint.password || config.username.includes(':')) {
    throw new Error('Invalid WebDAV endpoint or credentials')
  }
  const segments = config.remotePath.trim().split(/[\/\\]+/).filter(Boolean).map(decodeURIComponent)
    .filter((segment) => segment !== '.')
  if (!segments.length || segments.some((segment) => segment === '..' || /[\/\\\x00-\x1f\x7f]/.test(segment))) {
    throw new Error('Invalid WebDAV remote path')
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/' + segments.map(encodeURIComponent).join('/')
  endpoint.hash = ''
  return JSON.stringify([endpoint.href, config.username])
}

export function createBrowserMockBridge(): PrismBridge {
  let state = createInitialState()
  let coreVersion = '1.12.0'
  state.settings.theme = 'light'
  state.groups = cloneJson(demoGroups)
  state.nodes = createDemoNodes()
  state.activeNodeId = state.nodes[0]?.id ?? null
  try {
    const stored = localStorage.getItem(storageKey)
    if (stored) state = normalizePersistedState(JSON.parse(stored))
    coreVersion = localStorage.getItem(versionKey) ?? coreVersion
  } catch {
    // Browser storage can be unavailable in local-file and private sessions.
  }

  let status: CoreStatus = { running: false, coreVersion }
  let traffic: TrafficTick = { upBps: 0, downBps: 0, upTotal: 0, downTotal: 0 }
  let connections: ActiveConnection[] = []
  let timer: number | undefined
  let tick = 0
  let batch: AbortController | undefined
  let ruleSetBytes = 0
  let cache = { exists: false, sizeBytes: 0, updatedAt: null as number | null }
  const backups = new Map<string, string>()
  const trafficListeners = new Set<(value: TrafficTick) => void>()
  const logListeners = new Set<(value: LogEntry) => void>()

  function log(key: string, level: LogEntry['level'] = 'info') {
    const entry = { level, message: 'demo:' + key, timestamp: Date.now() }
    logListeners.forEach((listener) => listener(entry))
  }

  function emitTraffic() {
    trafficListeners.forEach((listener) => listener({ ...traffic }))
  }

  function updateTraffic() {
    tick += 1
    const active = connections.length > 0
    const upBps = active ? Math.round(9000 + 12000 * (1 + Math.sin(tick * 0.71))) : 0
    const downBps = active ? Math.round(105000 + 280000 * (1 + Math.sin(tick * 0.31))) : 0
    traffic = { upBps, downBps, upTotal: traffic.upTotal + upBps, downTotal: traffic.downTotal + downBps }
    connections = connections.map((connection) => ({
      ...connection, upload: connection.upload + Math.round(upBps / connections.length),
      download: connection.download + Math.round(downBps / connections.length),
    }))
    emitTraffic()
    if (active && tick % 8 === 0) log('demoLogTraffic')
  }

  function refreshCache() {
    cache = status.running && ruleSetBytes
      ? { exists: true, sizeBytes: ruleSetBytes, updatedAt: Date.now() }
      : { exists: false, sizeBytes: 0, updatedAt: null }
  }

  async function start(nodeId: string, config: string, settings: AppSettings) {
    const name = state.nodes.find((node) => node.id === nodeId)?.name ?? 'Demo'
    status = { ...status, running: true, nodeId, startedAt: Date.now() }
    const compiled = JSON.parse(config) as { route?: { rule_set?: unknown[] } }
    const resources = compiled.route?.rule_set
    ruleSetBytes = resources?.length ? new TextEncoder().encode(JSON.stringify(resources)).length : 0
    if (ruleSetBytes) refreshCache()
    traffic = { upBps: 0, downBps: 0, upTotal: 0, downTotal: 0 }
    tick = 0
    connections = ['docs', 'assets', ''].map((subdomain, index) => ({
      id: String(index), host: subdomain ? subdomain + '.example.com' : undefined,
      destination: '192.0.2.' + (index + 10) + ':443', network: 'tcp',
      rule: settings.routingMode, chains: [settings.routingMode === 'direct' ? 'direct' : name],
      processName: index === 2 ? 'Demo Updater' : 'Demo Browser',
      upload: 0, download: 0, startedAt: Date.now(),
    }))
    window.clearInterval(timer)
    updateTraffic()
    timer = window.setInterval(updateTraffic, 1000)
    log('demoLogStart')
  }

  async function runTests(kind: NodeTestKind, nodes: ProxyNode[], timeout: number,
    concurrency: number, progress?: (event: TestBatchProgress) => void): Promise<NodeTestResult[]> {
    batch?.abort()
    const current = new AbortController()
    batch = current
    let next = 0
    const results: NodeTestResult[] = []
    const report = (result?: NodeTestResult) => progress?.({ kind, completed: results.length, total: nodes.length, result })
    report()
    async function worker() {
      while (!current.signal.aborted && next < nodes.length) {
        const node = nodes[next++]
        if (kind === 'tcping' && isUdpOnlyProtocol(node.protocol)) {
          const result = { nodeId: node.id, kind, latencyMs: 0, unsupported: true } as const
          results.push(result)
          report(result)
          continue
        }
        const sample = [...node.server].reduce((sum, char) => sum + char.charCodeAt(0), node.port)
        const latencyMs = (kind === 'tcping' ? 20 : 65) + sample % 470
        const simulatedMs = kind === 'speed' ? 1400 + sample % 600 : 240 + latencyMs
        const failed = sample % 11 === 0 || timeout < simulatedMs
        const wait = Math.min(timeout, simulatedMs)
        const bytesPerSecond = (2 + sample % 290 / 10) * 1_000_000
        if (kind === 'speed' && !failed) {
          if (!await delay(wait / 2, current.signal)) return
          report({ nodeId: node.id, kind, bytesPerSecond: bytesPerSecond * 0.72 })
          if (!await delay(wait / 2, current.signal)) return
        } else if (!await delay(wait, current.signal)) return
        const result: NodeTestResult = kind === 'speed'
          ? { nodeId: node.id, kind, bytesPerSecond: failed ? -1 : bytesPerSecond }
          : { nodeId: node.id, kind, latencyMs: failed ? -1 : latencyMs }
        results.push(result)
        if (failed) log('demoLogTestTimeout', 'warn')
        report(result)
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(nodes.length, Math.max(1, concurrency)) }, worker))
      return results
    } finally {
      if (batch === current) batch = undefined
    }
  }

  return {
    async getPlatformInfo() { return { platform: 'browser' } },
    async getCoreStatus() { return { ...status } },
    startProxy: start,
    restartProxy: start,
    async stopProxy() {
      window.clearInterval(timer)
      status = { running: false, coreVersion: status.coreVersion }
      connections = []
      traffic = { ...traffic, upBps: 0, downBps: 0 }
      emitTraffic()
      log('demoLogStop')
    },
    async loadState() { return cloneJson(state) },
    async saveState(next) {
      state = cloneJson(next)
      try { localStorage.setItem(storageKey, JSON.stringify(next)) }
      catch { /* Keep the current session usable when storage is unavailable. */ }
    },
    async fetchSubscription() {
      await new Promise((resolve) => window.setTimeout(resolve, 350))
      return { body: demoLinks, userInfoHeader: 'upload=128000000; download=2400000000; total=10737418240; expire=' + (Math.floor(Date.now() / 1000) + 30 * 86400) }
    },
    testTcping: (nodes, timeout, concurrency, progress) => runTests('tcping', nodes, timeout, concurrency, progress),
    testRealDelay: (nodes, settings, progress) => runTests('realDelay', nodes, settings.delayTestTimeoutMs, settings.delayTestConcurrency, progress),
    testDownloadSpeed: (nodes, settings, progress) => runTests('speed', nodes, settings.speedTestTimeoutMs, settings.speedTestConcurrency, progress),
    async cancelTests() { batch?.abort() },
    async setSystemProxy() {},
    async checkAdminPrivileges() { return true },
    async downloadCore() {
      await new Promise((resolve) => window.setTimeout(resolve, 700))
      status = { ...status, coreVersion: '1.12.1' }
      try { localStorage.setItem(versionKey, '1.12.1') } catch { /* Version remains available in this session. */ }
      log('demoLogCore')
    },
    async getCoreVersion() { return status.coreVersion ?? null },
    async getAppVersion() { return appVersion },
    async checkAppUpdate(repo) {
      if (!isValidGithubRepo(repo)) throw new Error('Invalid GitHub repository')
      const controller = new AbortController()
      const timeout = window.setTimeout(() => controller.abort(), 15_000)
      try {
        const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json' },
          signal: controller.signal,
          redirect: 'error',
        })
        if (!response.ok) throw new Error(`GitHub Releases returned HTTP ${response.status}`)
        return parseGithubRelease(await response.json(), appVersion, repo)
      } finally { window.clearTimeout(timeout) }
    },
    async checkCoreUpdate() {
      const currentVersion = status.coreVersion ?? null
      return { currentVersion, latestVersion: currentVersion || '1.14.8', hasUpdate: false }
    },
    async installAppUpdate() {
      return { started: false, version: appVersion, action: 'up_to_date' }
    },
    onUpdateProgress() { return () => {} },
    async openExternalUrl(url) {
      if (!isValidHttpsUrl(url)) throw new Error('Expected an HTTPS URL')
      window.open(url, '_blank', 'noopener,noreferrer')
    },
    async getInstalledApps() {
      return [
        { label: '抖音', packageName: 'com.ss.android.ugc.aweme' },
        { label: '微信', packageName: 'com.tencent.mm' },
        { label: 'Chrome', packageName: 'com.android.chrome' },
        { label: 'Demo Browser', packageName: 'com.example.browser' },
        { label: 'Demo Mail', packageName: 'com.example.mail' },
        { label: 'Demo Maps', packageName: 'com.example.maps' },
        { label: 'Demo Updater', packageName: 'com.example.updater', isSystemApp: true },
      ]
    },
    async setPerAppProxy() {},
    onTraffic(listener) {
      trafficListeners.add(listener)
      listener({ ...traffic })
      return () => { trafficListeners.delete(listener) }
    },
    onLog(listener) {
      logListeners.add(listener)
      return () => { logListeners.delete(listener) }
    },
    async getConnections() { return cloneJson(connections) },
    async closeConnection(id) {
      connections = connections.filter((connection) => connection.id !== id)
      log('demoLogClose')
    },
    async closeAllConnections() { connections = []; log('demoLogClose') },
    async readClipboard() { return navigator.clipboard.readText() },
    async writeClipboard(value) { await navigator.clipboard.writeText(value) },
    async webdavTest(config) {
      try {
        webDavFile(config)
        return { ok: true, status: 207 }
      } catch { return { ok: false } }
    },
    async webdavUpload(config, payload) {
      JSON.parse(payload)
      if (new TextEncoder().encode(payload).length > 16 * 1024 * 1024) throw new Error('WebDAV backup exceeds 16 MB')
      backups.set(webDavFile(config), payload)
      return { ok: true, syncedAt: Date.now() }
    },
    async webdavDownload(config) {
      const payload = backups.get(webDavFile(config))
      if (payload === undefined) throw new Error('WebDAV backup not found')
      return { payload }
    },
    async getRuleSetCacheInfo() { return { ...cache } },
    async refreshRuleSetCache() { refreshCache() },
    async syncNativeTheme() {},
  }
}
