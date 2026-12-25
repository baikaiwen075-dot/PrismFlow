import { contextBridge, ipcRenderer } from 'electron';
import type { PrismBridge, TestBatchProgress, NodeTestResult } from '@prismflow/core';
import { batchChannel, channel } from '../ipc';

function invoke<K extends keyof PrismBridge>(method: K, ...args: unknown[]): ReturnType<NonNullable<PrismBridge[K]>> {
  return ipcRenderer.invoke(channel(method), ...args) as ReturnType<NonNullable<PrismBridge[K]>>;
}

function listen<T>(name: string, listener: (value: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(name, handler);
  return () => ipcRenderer.removeListener(name, handler);
}

let sequence = 0;
async function batch(
  method: 'testTcping' | 'testRealDelay' | 'testDownloadSpeed',
  args: unknown[],
  progress?: (value: TestBatchProgress) => void,
): Promise<NodeTestResult[]> {
  const id = String(++sequence);
  const unsubscribe = progress && listen(batchChannel(id), progress);
  try {
    return await invoke(method, id, ...args);
  } finally {
    unsubscribe?.();
  }
}

const bridge: PrismBridge = {
  getPlatformInfo: () => invoke('getPlatformInfo'),
  getCoreStatus: () => invoke('getCoreStatus'),
  startProxy: (...args) => invoke('startProxy', ...args),
  stopProxy: () => invoke('stopProxy'),
  restartProxy: (...args) => invoke('restartProxy', ...args),
  selectNode: (nodeId, outboundTag) => invoke('selectNode', nodeId, outboundTag),
  setRoutingMode: (mode) => invoke('setRoutingMode', mode),
  loadState: () => invoke('loadState'),
  saveState: (...args) => invoke('saveState', ...args),
  webdavTest: (config) => invoke('webdavTest', config),
  webdavUpload: (config, payload) => invoke('webdavUpload', config, payload),
  webdavDownload: (config) => invoke('webdavDownload', config),
  getRuleSetCacheInfo: () => invoke('getRuleSetCacheInfo'),
  refreshRuleSetCache: () => invoke('refreshRuleSetCache'),
  syncNativeTheme: (theme) => invoke('syncNativeTheme', theme),
  fetchSubscription: (...args) => invoke('fetchSubscription', ...args),
  testTcping: (nodes, timeout, concurrency, progress) => batch('testTcping', [nodes, timeout, concurrency], progress),
  testRealDelay: (nodes, settings, progress) => batch('testRealDelay', [nodes, settings], progress),
  testDownloadSpeed: (nodes, settings, progress) => batch('testDownloadSpeed', [nodes, settings], progress),
  cancelTests: () => invoke('cancelTests'),
  setSystemProxy: (...args) => invoke('setSystemProxy', ...args),
  checkAdminPrivileges: () => invoke('checkAdminPrivileges'),
  ...(process.platform === 'win32' ? {
    relaunchAsAdmin: () => invoke('relaunchAsAdmin'),
    captureScreenQrImages: () => invoke('captureScreenQrImages'),
  } : {}),
  downloadCore: (...args) => invoke('downloadCore', ...args),
  getCoreVersion: () => invoke('getCoreVersion'),
  getAppVersion: () => invoke('getAppVersion'),
  checkAppUpdate: (repo) => invoke('checkAppUpdate', repo),
  checkCoreUpdate: () => invoke('checkCoreUpdate'),
  installAppUpdate: (repo) => invoke('installAppUpdate', repo),
  onUpdateProgress: (listener) => listen(channel('updateProgress'), listener),
  openExternalUrl: (url) => invoke('openExternalUrl', url),
  getInstalledApps: () => invoke('getInstalledApps'),
  setPerAppProxy: (...args) => invoke('setPerAppProxy', ...args),
  getTelemetrySnapshot: () => invoke('getTelemetrySnapshot'),
  onStatusChange: (listener) => listen(channel('statusChange'), listener),
  onStateChange: (listener) => listen(channel('stateChange'), listener),
  onTraffic: (listener) => listen(channel('traffic'), listener),
  onLog: (listener) => listen(channel('log'), listener),
  getConnections: () => invoke('getConnections'),
  closeConnection: (...args) => invoke('closeConnection', ...args),
  closeAllConnections: () => invoke('closeAllConnections'),
  readClipboard: () => invoke('readClipboard'),
  writeClipboard: (...args) => invoke('writeClipboard', ...args),
};

contextBridge.exposeInMainWorld('prismBridge', bridge);
