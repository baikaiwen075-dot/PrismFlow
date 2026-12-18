import { app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, Menu, nativeTheme, net, powerMonitor, screen, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildSingBoxConfig, isValidHttpsUrl,
  type AppSettings, type AppUpdateInstallResult, type NativePlatform, type PersistedState, type PrismBridge,
  type ProxyNode, type SystemProxyMode, type TestBatchProgress,
} from '@prismflow/core';
import { batchChannel, channel } from '../ipc';
import { downloadAndInstallAppUpdate } from './services/appUpdater';
import { ClashApiClient } from './services/clashApi';
import { checkCoreUpdate, downloadCore } from './services/coreDownloader';
import { CoreProcessManager, probeSchema, type LogListener } from './services/coreProcess';
import {
  acquireInstanceLock, buildRelaunchAsAdminCommand, hasElevatedTakeoverFlag, shouldYieldToElevatedInstance,
} from './services/elevation';
import { electronFetch } from './services/electronFetch';
import { createDesktopFetch } from './services/networkClient';
import { watchNetworkRecovery, watchPowerResume, type ActiveCore } from './services/powerRecovery';
import { createProbeRunner } from './services/probeRunner';
import { createProxyClient } from './services/proxyHttp';
import { isMissing, StateStore } from './services/stateStore';
import { fetchSubscription } from './services/subscriptionFetcher';
import { resolveIconPath, resolveTrayColorState, setWindowStatusIcon, TrayManager } from './services/trayManager';
import { checkAppUpdate } from './services/updateChecker';
import { downloadWebDav, testWebDav, uploadWebDav } from './services/webdavSync';
import { runPowerShell } from './services/windowsShell';
import { WindowsSystemProxy } from './services/windowsSystemProxy';

app.setName('PrismFlow');
void startDesktop().catch((error: Error) => {
  dialog.showErrorBox('PrismFlow', error.message);
  app.quit();
});

async function startDesktop(): Promise<void> {
  const windows = process.platform === 'win32';
  if (windows && process.argv.some(arg => /^--?user-data-dir(?:=|$)/i.test(arg))) {
    throw new Error('Custom user data directories are unsupported');
  }
  const userData = app.getPath('userData');
  const systemProxy = new WindowsSystemProxy(userData);
  const currentIsAdmin = windows && await systemProxy.checkAdminPrivileges().catch(() => false);
  const takeoverElevated = windows && hasElevatedTakeoverFlag(process.argv);
  const primary = await acquireInstanceLock(
    (data) => app.requestSingleInstanceLock(data), { elevated: currentIsAdmin, takeoverElevated },
  );
  if (!primary) {
    app.quit();
    return;
  }
  await runDesktop(userData, systemProxy, windows, currentIsAdmin);
}

async function runDesktop(
  userData: string, systemProxy: WindowsSystemProxy, windows: boolean, currentIsAdmin: boolean,
): Promise<void> {
  let window: BrowserWindow | undefined;
  let takeoverRequested = false;
  let shutdownReady = false;
  let captureInProgress: Promise<string[]> | undefined;
  let elevationInProgress: Promise<void> | undefined;
  const shutdown = new AbortController();
  app.on('second-instance', (_event, commandLine, _workingDirectory, additionalData) => {
    if (windows && shouldYieldToElevatedInstance(currentIsAdmin, commandLine, additionalData)) {
      takeoverRequested = true;
      if (shutdownReady) app.quit();
    } else if (!takeoverRequested) {
      show();
    }
  });
  await app.whenReady();

  const runtime = join(userData, 'runtime');
  const ruleSetCache = join(runtime, 'cache.db');
  const executable = join(userData, 'bin', 'sing-box.exe');
  const store = new StateStore(userData);
  await mkdir(runtime, { recursive: true });
  if (windows) await systemProxy.restore();

  const platform: NativePlatform = windows ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  let tray: TrayManager | undefined;
  let saved = await store.load();
  applyNativeTheme(saved.settings.theme);
  let activeSystemProxy: SystemProxyMode = saved.settings.systemProxyMode;
  let activeTun = saved.settings.tunEnabled;
  let activeCore: ActiveCore | undefined;
  let starting: Promise<void> | undefined;
  let telemetry: AbortController | undefined;
  let clash: ClashApiClient | undefined;
  let exiting = false;
  let downloading = false;
  let appUpdateInProgress: Promise<AppUpdateInstallResult> | undefined;
  let pending = Promise.resolve();

  function queue<T>(work: () => Promise<T>): Promise<T> {
    if (shutdown.signal.aborted) return Promise.reject(new Error('PrismFlow is shutting down'));
    const operation = pending.then(work);
    pending = operation.then(() => {}, () => {});
    return operation;
  }

  const send = (name: string, data: unknown) => {
    if (window && !window.isDestroyed()) window.webContents.send(channel(name), data);
  };
  const log: LogListener = (entry) => send('log', entry);
  const report = (error: unknown) => log({ level: 'error', message: (error as Error).message, timestamp: Date.now() });

  const core = new CoreProcessManager(executable, runtime, log, (status) => {
    recovery?.cancel();
    networkRecovery?.cancel();
    activeCore = undefined;
    stopTelemetry();
    // Serialized with proxy writes, independent of long-running downloads on the desktop queue.
    if (windows) void systemProxy.restore().catch(report);
    refreshTray();
    report(new Error(status.error));
  });
  const recoveryOptions = {
    signal: shutdown.signal, queue, report,
    current: () => core.getCoreStatus().running ? activeCore : undefined,
    restart: restartSession,
  };
  const recovery = windows ? watchPowerResume(powerMonitor, recoveryOptions) : undefined;
  const networkRecovery = windows ? watchNetworkRecovery({
    ...recoveryOptions,
    probe: async (session, probeSignal) => {
      const client = createProxyClient(session.settings.mixedPort);
      try {
        const target = new URL(session.settings.delayTestUrl || 'http://www.gstatic.com/generate_204');
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) return false;
        target.hash = '';
        const signal = AbortSignal.any([probeSignal, AbortSignal.timeout(5000)]);
        // A redirect already proves connectivity. Don't follow it or fall back to a direct request.
        const reply = await client.request(target, signal);
        const status = reply.response.statusCode ?? 0;
        reply.close();
        return status >= 200 && status < 400;
      } catch {
        return false;
      } finally {
        client.close();
      }
    },
  }) : undefined;
  const probes = createProbeRunner(executable, runtime, async () => probeSchema(await core.getCoreVersion()));
  const fetchNetwork = createDesktopFetch({
    getLocalProxyPort: () => core.getCoreStatus().running ? activeCore?.settings.mixedPort : undefined,
    useElectronNet: typeof net.fetch === 'function' ? electronFetch : undefined,
  });
  app.on('before-quit', (event) => {
    if (exiting) return;
    event.preventDefault();
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    void (async () => {
      const results = await Promise.allSettled([probes.cancelTests(), pending, store.flush()]);
      const stopped = await Promise.allSettled([stop()]);
      for (const result of [...results, ...stopped]) if (result.status === 'rejected') report(result.reason);
      tray?.destroy();
      exiting = true;
      app.quit();
    })();
  });
  shutdownReady = true;
  if (takeoverRequested) {
    app.quit();
    return;
  }
  await core.getCoreVersion().catch(report);
  if (shutdown.signal.aborted) return;

  function refreshTray(): void {
    const status = core.getCoreStatus();
    const colorState = resolveTrayColorState(status.running, activeSystemProxy, activeTun);
    if (windows && window && !window.isDestroyed()) {
      setWindowStatusIcon(window, colorState);
    }
    tray?.update(
      status,
      saved.settings.routingMode,
      activeSystemProxy,
      activeTun,
      saved.nodes.find(({ id }) => id === status.nodeId)?.name,
      saved.settings.language,
    );
  }

  function stopTelemetry(): void {
    const hadTelemetry = telemetry !== undefined;
    telemetry?.abort();
    telemetry = undefined;
    clash = undefined;
    if (hadTelemetry) send('traffic', { upBps: 0, downBps: 0, upTotal: 0, downTotal: 0 });
  }

  async function applySystemProxy(
    mode: SystemProxyMode, port = activeCore?.settings.mixedPort, bypass?: string[],
  ): Promise<void> {
    if (windows) {
      if (mode === 'set' && (!core.getCoreStatus().running || port === undefined)) {
        await systemProxy.restore();
      } else {
        await systemProxy.set(mode, '127.0.0.1', port ?? saved.settings.mixedPort, bypass);
      }
    }
    activeSystemProxy = mode;
    refreshTray();
  }

  function configMatchesSchema(configJson: string, schema: '1.11' | 'modern'): boolean {
    try {
      const parsed = JSON.parse(configJson) as { route?: { default_domain_resolver?: unknown } } | null;
      const isModern = Boolean(parsed?.route?.default_domain_resolver);
      return schema === 'modern' ? isModern : !isModern;
    } catch {
      return true;
    }
  }

  async function start(...args: Parameters<typeof startCore>): Promise<void> {
    // A status poll during the gap between children must not turn a settings
    // change into an offline-only save. Don't wait on unrelated queued work.
    starting = startCore(...args);
    try { await starting; }
    finally { starting = undefined; }
  }

  async function startCore(
    nodeId: string, config: string, settings: AppSettings, restart: boolean, trustedConfig = false,
  ): Promise<void> {
    shutdown.signal.throwIfAborted();
    if (windows && settings.tunEnabled && !await systemProxy.checkAdminPrivileges()) {
      throw new Error('Run PrismFlow as administrator to enable TUN.');
    }
    let effectiveConfig = config;
    const liveVersion = await core.getCoreVersion().catch(() => null);
    if (!trustedConfig && liveVersion) {
      const liveSchema = probeSchema(liveVersion);
      if (!configMatchesSchema(config, liveSchema)) {
        const node = saved.nodes.find(({ id }) => id === nodeId);
        if (node) {
          effectiveConfig = JSON.stringify(buildSingBoxConfig({
            node, settings, rules: saved.rules, nodes: saved.nodes, groups: saved.groups, scenarios: saved.scenarios,
            platform, schema: liveSchema, clashApiSecret: randomUUID(),
          }));
        }
      }
    }
    if ((restart || core.getCoreStatus().running) && liveVersion) {
      await core.checkConfig(effectiveConfig, shutdown.signal);
    }
    stopTelemetry();
    try {
      if (restart || core.getCoreStatus().running) await core.restartProxy(nodeId, effectiveConfig, settings, shutdown.signal);
      else await core.startProxy(nodeId, effectiveConfig, settings, shutdown.signal);
      activeTun = settings.tunEnabled;
      await applySystemProxy(settings.systemProxyMode, settings.mixedPort);
      const endpoint = core.clashEndpoint;
      if (!core.getCoreStatus().running) throw new Error('sing-box stopped during startup');
      if (endpoint) {
        clash = new ClashApiClient(endpoint);
        telemetry = new AbortController();
        void clash.streamTraffic((tick) => {
          if (tick.downBps > 0) networkRecovery?.noteActivity();
          send('traffic', tick);
        }, telemetry.signal);
        void clash.streamLogs(log, telemetry.signal);
      }
      activeCore = { nodeId, config: effectiveConfig, settings };
    } catch (error) {
      await stop();
      throw error;
    } finally {
      refreshTray();
    }
  }

  async function stop(): Promise<void> {
    recovery?.cancel();
    networkRecovery?.cancel();
    activeCore = undefined;
    stopTelemetry();
    try {
      if (windows) await systemProxy.restore();
    } finally {
      await core.stopProxy();
      refreshTray();
    }
  }

  async function save(state: PersistedState): Promise<void> {
    await store.save(state);
    saved = state;
    applyNativeTheme(saved.settings.theme);
    if (!activeCore) {
      activeSystemProxy = state.settings.systemProxyMode;
      activeTun = state.settings.tunEnabled;
    }
    refreshTray();
  }

  function applyNativeTheme(theme: AppSettings['theme']): void {
    nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system';
  }

  async function refreshRuleSetCache(): Promise<void> {
    const current = activeCore;
    try {
      if (current) await stop();
      await rm(ruleSetCache, { force: true });
    } finally {
      if (current) {
        await start(current.nodeId, current.config, { ...current.settings, systemProxyMode: activeSystemProxy }, false);
      }
    }
  }

  async function configureFromTray(node: ProxyNode, settings: AppSettings): Promise<void> {
    const schema = probeSchema(await core.getCoreVersion());
    const config = buildSingBoxConfig({
      node, settings, rules: saved.rules, nodes: saved.nodes, groups: saved.groups, scenarios: saved.scenarios,
      platform, schema, clashApiSecret: randomUUID(),
    });
    await start(node.id, JSON.stringify(config), settings, core.getCoreStatus().running, true);
  }

  async function restartSession(current: ActiveCore): Promise<void> {
    const settings = { ...current.settings, systemProxyMode: activeSystemProxy, tunEnabled: activeTun };
    const node = saved.nodes.find(({ id }) => id === current.nodeId);
    if (node) await configureFromTray(node, settings);
    else await start(current.nodeId, current.config, settings, core.getCoreStatus().running);
  }

  const trayAction = (work: () => Promise<void>) => () => {
    void queue(work).catch((error: Error) => {
      report(error);
      dialog.showErrorBox('PrismFlow', error.message);
      refreshTray();
    });
  };

  const development = process.env.VITE_DEV_SERVER_URL && !app.isPackaged
    ? new URL(process.env.VITE_DEV_SERVER_URL) : undefined;
  if (development && (!['http:', 'https:'].includes(development.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(development.hostname) ||
    development.username || development.password)) throw new Error('Expected a local Vite development URL');
  const html = app.isPackaged ? join(process.resourcesPath, 'ui', 'index.html')
    : join(__dirname, '../../../packages/ui/dist/index.html');
  const renderer = development?.href ?? pathToFileURL(html).href;
  const trusted = (url: string) => {
    try {
      const actual = new URL(url);
      return development ? actual.origin === development.origin
        : actual.protocol === 'file:' && fileURLToPath(actual) === html;
    } catch { return false; }
  };

  function show(): void {
    if (!window || window.isDestroyed() || captureInProgress || shutdown.signal.aborted) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  async function captureScreens(sourceWindow: BrowserWindow): Promise<string[]> {
    sourceWindow.hide();
    await delay(220);
    const thumbnailSize = screen.getAllDisplays().reduce((size, display) => ({
      width: Math.min(3840, Math.max(size.width, Math.round(display.size.width * display.scaleFactor))),
      height: Math.min(2160, Math.max(size.height, Math.round(display.size.height * display.scaleFactor))),
    }), { width: 1, height: 1 });
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize });
    return sources.filter(({ thumbnail }) => !thumbnail.isEmpty()).map(({ thumbnail }) => thumbnail.toDataURL());
  }

  type IpcMethods = Omit<PrismBridge, 'onLog' | 'onTraffic' | 'onUpdateProgress' | 'testTcping' | 'testRealDelay' | 'testDownloadSpeed'>;
  const methods: IpcMethods = {
    getPlatformInfo: async () => ({ platform, arch: process.arch }),
    getCoreStatus: async () => {
      await starting?.catch(() => {});
      return core.getCoreStatus();
    },
    getCoreVersion: () => core.getCoreVersion(),
    getAppVersion: async () => app.getVersion(),
    checkAppUpdate: (repo) => checkAppUpdate(app.getVersion(), repo, shutdown.signal, fetchNetwork),
    checkCoreUpdate: async () => checkCoreUpdate(await core.getCoreVersion(), shutdown.signal, fetchNetwork),
    installAppUpdate: (repo) => {
      if (appUpdateInProgress) {
        return Promise.reject(new Error('An application update is already in progress'));
      }
      const task = downloadAndInstallAppUpdate({
        currentVersion: app.getVersion(),
        repo: repo?.trim() || saved.settings.updateRepo,
        arch: process.arch,
        execPath: process.execPath,
        isPackaged: app.isPackaged,
        signal: shutdown.signal,
        fetcher: fetchNetwork,
        onProgress: (event) => send('updateProgress', event),
        scheduleQuit: () => { setTimeout(() => app.quit(), 350); },
      });
      appUpdateInProgress = task.finally(() => { appUpdateInProgress = undefined; });
      return appUpdateInProgress;
    },
    openExternalUrl: async (url) => {
      if (!isValidHttpsUrl(url)) throw new Error('Expected an HTTPS URL');
      await shell.openExternal(new URL(url).href);
    },
    startProxy: (...args) => queue(() => start(...args, false)),
    stopProxy: () => {
      recovery?.cancel();
      networkRecovery?.cancel();
      return queue(stop);
    },
    restartProxy: (...args) => queue(() => start(...args, true)),
    loadState: async () => saved,
    saveState: (state) => queue(() => save(state)),
    webdavTest: testWebDav,
    webdavUpload: uploadWebDav,
    webdavDownload: downloadWebDav,
    getRuleSetCacheInfo: async () => {
      try {
        const info = await stat(ruleSetCache);
        return { exists: true, sizeBytes: info.size, updatedAt: info.mtimeMs };
      } catch (error) {
        if (!isMissing(error)) throw error;
        return { exists: false, sizeBytes: 0, updatedAt: null };
      }
    },
    refreshRuleSetCache: () => queue(refreshRuleSetCache),
    syncNativeTheme: async (theme) => applyNativeTheme(theme),
    fetchSubscription: (url, userAgent) => fetchSubscription(url, userAgent, undefined, fetchNetwork),
    cancelTests: () => probes.cancelTests(),
    // Only the running core's loopback listener is a valid system proxy target.
    setSystemProxy: (mode, _host, _port, bypass) => queue(() => applySystemProxy(mode, activeCore?.settings.mixedPort, bypass)),
    checkAdminPrivileges: async () => currentIsAdmin,
    ...(windows ? {
      relaunchAsAdmin: async () => {
        if (currentIsAdmin) return;
        elevationInProgress ??= runPowerShell(
          buildRelaunchAsAdminCommand(process.execPath, app.isPackaged ? [] : [app.getAppPath()], dirname(process.execPath)),
        ).then(() => {
          // Wait for the elevated instance to acquire takeover via second-instance before exiting.
        }).finally(() => { elevationInProgress = undefined; });
        await elevationInProgress;
      },
      captureScreenQrImages: async () => {
        if (!window || window.isDestroyed()) return [];
        captureInProgress ??= captureScreens(window).finally(() => {
          captureInProgress = undefined;
          show();
        });
        return captureInProgress;
      },
    } : {}),
    downloadCore: (version) => {
      if (downloading) return Promise.reject(new Error('sing-box update is already in progress'));
      return queue(async () => {
        const previous = activeCore;
        let stoppedForSwap = false;
        let nextVersion: string | null = null;
        downloading = true;
        send('updateProgress', { target: 'core', stage: 'checking' });
        try {
          await probes.cancelTests();
          let lastLog = -Infinity;
          let lastUi = -Infinity;
          await downloadCore(executable, version, (received, total, bytesPerSecond) => {
            const now = Date.now();
            if (now - lastUi >= 200 || (total > 0 && received >= total)) {
              lastUi = now;
              send('updateProgress', {
                target: 'core',
                stage: 'downloading',
                receivedBytes: received,
                totalBytes: total,
                bytesPerSecond,
              });
            }
            if (now - lastLog < 1000 && received !== total) return;
            lastLog = now;
            log({ level: 'info', message: `Core download: ${received}${total ? ` / ${total}` : ''} bytes`, timestamp: now });
          }, shutdown.signal, fetchNetwork, async () => {
            send('updateProgress', { target: 'core', stage: 'installing' });
            if (previous) {
              stoppedForSwap = true;
              await stop();
            }
          }, async () => {
            nextVersion = await core.getCoreVersion();
            if (!nextVersion) throw new Error('Downloaded sing-box binary failed version check');
            if (previous) {
              send('updateProgress', { target: 'core', stage: 'restarting', message: nextVersion });
              await restartSession(previous);
            }
          });
          send('updateProgress', { target: 'core', stage: 'done', message: nextVersion ?? undefined });
        } catch (error) {
          await core.getCoreVersion().catch(() => null);
          send('updateProgress', { target: 'core', stage: 'error', message: error instanceof Error ? error.message : String(error) });
          if (stoppedForSwap && previous && !core.getCoreStatus().running) {
            await start(previous.nodeId, previous.config, { ...previous.settings, systemProxyMode: activeSystemProxy }, false, true).catch(report);
          }
          throw error;
        } finally {
          downloading = false;
        }
      });
    },
    getInstalledApps: async () => [],
    setPerAppProxy: async () => { throw new Error('Per-app proxy settings are available on Android'); },
    getConnections: async () => await clash?.getConnections() ?? [],
    closeConnection: async (id) => clash?.closeConnection(id),
    closeAllConnections: async () => clash?.closeAllConnections(),
    readClipboard: async () => clipboard.readText(),
    writeClipboard: async (value) => clipboard.writeText(value),
  };

  function assertSender(event: Electron.IpcMainInvokeEvent): void {
    const contents = window?.webContents;
    if (shutdown.signal.aborted || !contents || event.sender !== contents ||
      event.senderFrame !== contents.mainFrame || !trusted(event.senderFrame.url)) {
      throw new Error('Untrusted PrismFlow IPC sender');
    }
  }

  for (const [name, handler] of Object.entries(methods)) {
    ipcMain.handle(channel(name), (event, ...args) => {
      assertSender(event);
      return (handler as (...args: unknown[]) => unknown)(...args);
    });
  }

  function registerBatch<Args extends unknown[]>(
    name: string, run: (...args: [...Args, (data: TestBatchProgress) => void]) => ReturnType<PrismBridge['testTcping']>,
  ): void {
    ipcMain.handle(channel(name), (event, id: string, ...args: Args) => {
      assertSender(event);
      if (downloading && name !== 'testTcping') throw new Error('sing-box is being updated');
      if (typeof id !== 'string' || !/^\d{1,16}$/.test(id)) throw new Error('Invalid probe batch ID');
      const frame = event.senderFrame;
      return run(...args, (data) => {
        if (frame && !frame.detached && trusted(frame.url)) frame.send(batchChannel(id), data);
      });
    });
  }

  registerBatch('testTcping', probes.testTcping.bind(probes));
  registerBatch('testRealDelay', probes.testRealDelay.bind(probes));
  registerBatch('testDownloadSpeed', probes.testDownloadSpeed.bind(probes));

  Menu.setApplicationMenu(null);
  window = new BrowserWindow({
    width: 1200, height: 820, minWidth: 360, minHeight: 480,
    autoHideMenuBar: true,
    icon: resolveIconPath('idle'),
    backgroundColor: '#efeff4',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-redirect', (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      callback(sources[0] ? { video: sources[0] } : {});
    } catch {
      callback({});
    }
  });
  window.on('close', (event) => {
    if (!exiting && !shutdown.signal.aborted) {
      event.preventDefault();
      window?.hide();
    }
  });

  tray = new TrayManager({
    show,
    toggleConnection: trayAction(async () => {
      if (core.getCoreStatus().running) return stop();
      const node = saved.nodes.find(({ id }) => id === saved.activeNodeId) ?? saved.nodes[0];
      if (!node) return show();
      await configureFromTray(node, saved.settings);
      if (saved.activeNodeId !== node.id) {
        await save({ ...saved, activeNodeId: node.id });
        window?.reload();
      }
    }),
    setRouting: (routingMode) => trayAction(async () => {
      const settings = { ...saved.settings, routingMode };
      const node = saved.nodes.find(({ id }) => core.getCoreStatus().nodeId === id);
      if (node) await configureFromTray(node, settings);
      await save({ ...saved, settings });
      window?.reload();
    })(),
    toggleSystemProxy: trayAction(async () => {
      const systemProxyMode = saved.settings.systemProxyMode === 'set' ? 'clear' : 'set';
      const settings = { ...saved.settings, systemProxyMode } satisfies AppSettings;
      await applySystemProxy(systemProxyMode);
      await save({ ...saved, settings });
      window?.reload();
    }),
    quit: () => app.quit(),
  });
  refreshTray();
  app.on('activate', show);
  process.once('SIGINT', () => app.quit());
  process.once('SIGTERM', () => app.quit());
  process.once('uncaughtException', (error) => {
    report(error);
    app.quit();
  });
  await window.loadURL(renderer);
}
