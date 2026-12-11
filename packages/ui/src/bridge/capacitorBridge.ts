import { buildProbeBatchConfig, isValidGithubRepo, isValidHttpsUrl, normalizePersistedState, parseGithubRelease, type AppSettings,
  type PrismBridge, type ProxyNode, type TestBatchProgress, type NodeTestResult } from '@prismflow/core'

interface ListenerHandle { remove(): Promise<void> }
type NativeMethod = Exclude<keyof PrismBridge, 'onTraffic' | 'onLog' | 'onUpdateProgress'>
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
  const invoke = <T>(method: NativeMethod, options?: object) => plugin[method](options) as Promise<T>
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
  const probe = (nodes: ProxyNode[], settings: AppSettings) => ({
    settings,
    probes: nodes.map((node) => ({
      nodeId: node.id,
      config: buildProbeBatchConfig({
        nodes: [node],
        startPort: 1,
        hysteria2DefaultUpMbps: settings.hysteria2DefaultUpMbps,
        hysteria2DefaultDownMbps: settings.hysteria2DefaultDownMbps,
      }).config,
    })),
  })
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
    loadState: async () => {
      const { state } = await invoke<{ state: unknown }>('loadState')
      return normalizePersistedState(state)
    },
    saveState: (state) => invoke('saveState', { state }),
    fetchSubscription: (url, userAgent) => invoke('fetchSubscription', { url, userAgent }),
    testTcping: (nodes, timeoutMs, concurrency, progress) =>
      test('testTcping', { nodes, timeoutMs, concurrency }, progress),
    testRealDelay: (nodes, settings, progress) => test('testRealDelay', probe(nodes, settings), progress),
    testDownloadSpeed: (nodes, settings, progress) => test('testDownloadSpeed', probe(nodes, settings), progress),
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
