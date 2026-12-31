import { isValidGithubRepo, isValidHttpsUrl, normalizePersistedState, parseGithubRelease, type AppSettings,
  type PrismBridge, type ProxyNode, type TestBatchProgress, type NodeTestResult, type ProbePoolConfigOptions } from '@prismflow/core'

function probeSecret(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

interface ListenerHandle { remove(): Promise<void> }
type ProbeSchema = NonNullable<ProbePoolConfigOptions['schema']>
type NativeMethod = Exclude<keyof PrismBridge, 'onTraffic' | 'onLog' | 'onUpdateProgress' | 'onStatusChange' | 'onStateChange' | 'getTelemetrySnapshot'>
type NativePlugin = Record<NativeMethod, (options?: object) => Promise<unknown>> & {
  addListener(event: string, listener: (value: never) => void): ListenerHandle | Promise<ListenerHandle>
}

declare global {
  interface Window {
    Capacitor?: { Plugins?: { ProxyBridge?: NativePlugin } }
  }
}

export function createCapacitorBridge(plugin: NativePlugin): PrismBridge {
  let sequence = 0
  let cachedProbeSchema: ProbeSchema | undefined
  const invoke = <T>(method: NativeMethod, options?: object) => plugin[method](options) as Promise<T>
  const resolveProbeSchema = async (): Promise<ProbeSchema> => {
    if (typeof plugin.getCoreVersion !== 'function') return 'modern'
    if (cachedProbeSchema) return cachedProbeSchema
    try {
      const { version } = await invoke<{ version: string | null }>('getCoreVersion')
      const match = /\b(?:v)?(\d+)\.(\d+)/.exec(version ?? '')
      if (!match) return 'modern'
      const major = Number(match[1])
      const minor = Number(match[2])
      cachedProbeSchema = major > 1 || (major === 1 && minor >= 13) ? 'modern' : '1.11'
      return cachedProbeSchema
    } catch {
      // Retry on the next batch if the native core was not ready.
      return 'modern'
    }
  }
  const listen = <T>(event: string, listener: (value: T) => void) => {
    let active = true
    const handle = Promise.resolve(plugin.addListener(event, (value: T) => { if (active) listener(value) }))
    return {
      ready: handle.then(() => undefined),
      remove: () => {
        active = false
        void handle.then((subscription) => subscription.remove()).catch(() => {})
      },
    }
  }
  const test = async (method: 'testTcping' | 'testRealDelay' | 'testDownloadSpeed',
    options: object, onProgress?: (progress: TestBatchProgress) => void) => {
    const batchId = String(++sequence)
    const subscription = onProgress && listen('testProgress', ({ batchId: source, ...progress }:
      TestBatchProgress & { batchId: string }) => { if (source === batchId) onProgress(progress) })
    try {
      await subscription?.ready
      return (await invoke<{ results: NodeTestResult[] }>(method, { ...options, batchId })).results
    } finally { subscription?.remove() }
  }
  const runProbeTest = async (
    method: 'testRealDelay' | 'testDownloadSpeed',
    kind: 'realDelay' | 'speed',
    nodes: ProxyNode[],
    settings: AppSettings,
    onProgress?: (progress: TestBatchProgress) => void,
  ): Promise<NodeTestResult[]> => {
    const { buildProbePoolConfig } = await import('@prismflow/core/singbox')
    const schema = await resolveProbeSchema()
    const maxPoolNodes = 64
    const concurrency = kind === 'speed' ? settings.speedTestConcurrency : settings.delayTestConcurrency
    const pools: Array<{ config: Record<string, unknown>; nodeIds: string[]; nodeTags: string[]; selectorTags: string[] }> = []
    const failures = new Map<string, NodeTestResult>()
    let completed = 0
    const recordFailure = (nodeId: string, reason: string) => {
      const result: NodeTestResult = kind === 'speed'
        ? { nodeId, kind: 'speed', bytesPerSecond: 0, error: reason }
        : { nodeId, kind: 'realDelay', latencyMs: -1, error: reason }
      failures.set(nodeId, result)
      onProgress?.({ kind, completed: ++completed, total: nodes.length, result })
    }
    for (let index = 0; index < nodes.length; index += maxPoolNodes) {
      const chunk = nodes.slice(index, index + maxPoolNodes)
      try {
        const workerCount = Math.min(chunk.length, kind === 'speed' ? 2 : 4, Math.max(1, Math.floor(concurrency) || 1))
        const built = buildProbePoolConfig({
          nodes: chunk,
          schema,
          workerPorts: Array.from({ length: workerCount }, (_, w) => w + 1),
          clashApiPort: workerCount + 1,
          clashApiSecret: probeSecret(),
          hysteria2DefaultUpMbps: settings.hysteria2DefaultUpMbps,
          hysteria2DefaultDownMbps: settings.hysteria2DefaultDownMbps,
        })
        for (const skipped of built.skipped ?? []) {
          recordFailure(skipped.nodeId, skipped.error || 'Unsupported node configuration')
        }
        if (built.nodeTags.length > 0) {
          pools.push({
            config: built.config,
            nodeIds: built.nodeTags.map(({ nodeId }) => nodeId),
            nodeTags: built.nodeTags.map(({ tag }) => tag),
            selectorTags: built.selectorTags,
          })
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Unsupported node configuration'
        for (const node of chunk) recordFailure(node.id, reason)
      }
    }
    if (!pools.length) {
      return nodes.map((node) => failures.get(node.id)!)
    }
    const nativeResults = await test(method, { settings, pools }, onProgress
      ? (progress) => onProgress({ ...progress, completed: failures.size + progress.completed, total: nodes.length })
      : undefined)
    const byId = new Map<string, NodeTestResult>(failures)
    for (const result of nativeResults) byId.set(result.nodeId, result)
    return nodes.map((node) => byId.get(node.id) ?? (kind === 'speed'
      ? { nodeId: node.id, kind: 'speed', bytesPerSecond: 0, error: 'Missing test result' }
      : { nodeId: node.id, kind: 'realDelay', latencyMs: -1, error: 'Missing test result' }))
  }
  const subscribe = <T>(event: string, listener: (value: T) => void) => {
    const subscription = listen(event, listener)
    void subscription.ready.catch(() => {})
    return subscription.remove
  }

  return {
    getPlatformInfo: () => invoke('getPlatformInfo'),
    getCoreStatus: () => invoke('getCoreStatus'),
    startProxy: (nodeId, configJson, settings) => invoke('startProxy', { nodeId, configJson, settings }),
    stopProxy: () => invoke('stopProxy'),
    restartProxy: (nodeId, configJson, settings) => invoke('restartProxy', { nodeId, configJson, settings }),
    selectNode: async (nodeId, outboundTag) => (await invoke<{ switched: boolean }>('selectNode', { nodeId, outboundTag })).switched,
    setRoutingMode: async (mode) => (await invoke<{ switched: boolean }>('setRoutingMode', { mode })).switched,
    onStatusChange: (listener) => subscribe('statusChange', listener),
    loadState: async () => {
      const { state } = await invoke<{ state: unknown }>('loadState')
      return normalizePersistedState(state)
    },
    saveState: (state) => invoke('saveState', { state }),
    fetchSubscription: (url, userAgent) => invoke('fetchSubscription', { url, userAgent }),
    testTcping: (nodes, timeoutMs, concurrency, progress) =>
      test('testTcping', { nodes, timeoutMs, concurrency }, progress),
    testRealDelay: (nodes, settings, progress) => runProbeTest('testRealDelay', 'realDelay', nodes, settings, progress),
    testDownloadSpeed: (nodes, settings, progress) => runProbeTest('testDownloadSpeed', 'speed', nodes, settings, progress),
    cancelTests: () => invoke('cancelTests'),
    setSystemProxy: () => invoke('setSystemProxy'),
    checkAdminPrivileges: async () => (await invoke<{ granted: boolean }>('checkAdminPrivileges')).granted,
    downloadCore: () => invoke('downloadCore'),
    getCoreVersion: async () => (await invoke<{ version: string | null }>('getCoreVersion')).version,
    getAppVersion: async () => (await invoke<{ version: string }>('getAppVersion')).version,
    checkAppUpdate: async (repo) => {
      if (!isValidGithubRepo(repo)) throw new Error('Invalid GitHub repository')
      const { currentVersion, release } = await invoke<{ currentVersion: string; release: unknown }>('checkAppUpdate', { repo })
      return parseGithubRelease(release, currentVersion, repo)
    },
    installAppUpdate: (repo) => invoke('installAppUpdate', repo ? { repo } : {}),
    onUpdateProgress: (listener) => subscribe('updateProgress', listener),
    openExternalUrl: async (url) => {
      if (!isValidHttpsUrl(url)) throw new Error('Expected an HTTPS URL')
      await invoke('openExternalUrl', { url: new URL(url).href })
    },
    getInstalledApps: async () => (await invoke<{ apps: Awaited<ReturnType<PrismBridge['getInstalledApps']>> }>('getInstalledApps')).apps,
    setPerAppProxy: (config) => invoke('setPerAppProxy', { config }),
    onTraffic: (listener) => subscribe('traffic', listener),
    onLog: (listener) => subscribe('log', listener),
    getConnections: async () => (await invoke<{ connections: Awaited<ReturnType<PrismBridge['getConnections']>> }>('getConnections')).connections,
    closeConnection: (id) => invoke('closeConnection', { id }),
    closeAllConnections: () => invoke('closeAllConnections'),
    readClipboard: async () => (await invoke<{ text: string }>('readClipboard')).text,
    writeClipboard: (text) => invoke('writeClipboard', { text }),
    scanNativeQr: async (mode) => (await invoke<{ text: string | null }>('scanNativeQr', { mode })).text,
    webdavTest: (config) => invoke('webdavTest', { config }),
    webdavUpload: (config, payload) => invoke('webdavUpload', { config, payload }),
    webdavDownload: (config) => invoke('webdavDownload', { config }),
    saveBackupFile: (payload) => invoke('saveBackupFile', { payload }),
    getRuleSetCacheInfo: () => invoke('getRuleSetCacheInfo'),
    refreshRuleSetCache: () => invoke('refreshRuleSetCache'),
    syncNativeTheme: (theme) => invoke('syncNativeTheme', { theme }),
  }
}
