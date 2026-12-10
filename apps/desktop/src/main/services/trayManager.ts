import { app, Menu, nativeImage, Tray, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AppSettings, CoreStatus, RoutingMode, SystemProxyMode } from '@prismflow/core';

interface TrayActions {
  show(): void;
  toggleConnection(): void;
  setRouting(mode: RoutingMode): void;
  toggleSystemProxy(): void;
  quit(): void;
}

export type TrayColorState = 'idle' | 'core' | 'proxy' | 'tun';

const trayText = {
  'zh-CN': {
    connected: '已连接',
    disconnected: '未连接',
    modeCore: '仅内核',
    modeProxy: '系统代理',
    modeTun: 'TUN',
    show: '显示主窗口',
    connect: '连接',
    disconnect: '断开连接',
    routing: '路由模式',
    modes: { rule: '规则分流', global: '全局代理', direct: '全部直连' },
    systemProxy: '系统代理',
    quit: '退出',
  },
  'en-US': {
    connected: 'Connected',
    disconnected: 'Disconnected',
    modeCore: 'Core only',
    modeProxy: 'System proxy',
    modeTun: 'TUN',
    show: 'Show Window',
    connect: 'Connect',
    disconnect: 'Disconnect',
    routing: 'Routing Mode',
    modes: { rule: 'Rule', global: 'Global', direct: 'Direct' },
    systemProxy: 'System Proxy',
    quit: 'Quit',
  },
} as const;

export function resolveTrayColorState(
  running: boolean,
  proxy: SystemProxyMode,
  tunEnabled: boolean,
): TrayColorState {
  if (!running) return 'idle';
  if (tunEnabled) return 'tun';
  if (proxy === 'set') return 'proxy';
  return 'core';
}

export function resolveIconPath(state: TrayColorState): string {
  if (process.platform === 'win32') {
    const filename = `${state}.ico`;
    const candidates = [
      join(app.isPackaged ? process.resourcesPath : __dirname, 'icons', filename),
      join(app.getAppPath(), 'dist', 'icons', filename),
    ];
    const icoPath = candidates.find((path) => existsSync(path));
    if (icoPath) return icoPath;
  }
  return join(__dirname, `icon-${state}.png`);
}

export function setWindowStatusIcon(
  window: BrowserWindow,
  state: TrayColorState,
  language: AppSettings['language'],
): void {
  window.setIcon(resolveIconPath(state));
  if (state === 'idle') {
    window.setOverlayIcon(null, '');
  } else {
    const labels = trayText[language === 'en-US' ? 'en-US' : 'zh-CN'];
    const label = state === 'tun' ? labels.modeTun : state === 'proxy' ? labels.modeProxy : labels.modeCore;
    window.setOverlayIcon(nativeImage.createFromPath(join(__dirname, `badge-${state}.png`)), label);
  }
}

export class TrayManager {
  private readonly tray: Tray;
  private readonly icons: Record<TrayColorState, Electron.NativeImage> = {
    idle: nativeImage.createFromPath(resolveIconPath('idle')),
    core: nativeImage.createFromPath(resolveIconPath('core')),
    proxy: nativeImage.createFromPath(resolveIconPath('proxy')),
    tun: nativeImage.createFromPath(resolveIconPath('tun')),
  };

  constructor(private readonly actions: TrayActions) {
    this.tray = new Tray(this.icons.idle);
    this.tray.on('double-click', () => this.actions.show());
  }

  update(
    status: CoreStatus,
    routing: RoutingMode,
    proxy: SystemProxyMode,
    tunEnabled = false,
    nodeName?: string,
    language: AppSettings['language'] = 'zh-CN',
  ): void {
    const labels = trayText[language === 'en-US' ? 'en-US' : 'zh-CN'];
    const colorState = resolveTrayColorState(status.running, proxy, tunEnabled);
    this.tray.setImage(this.icons[colorState]);

    const modeTag = colorState === 'tun'
      ? labels.modeTun
      : colorState === 'proxy'
        ? labels.modeProxy
        : labels.modeCore;
    const tip = status.running
      ? `PrismFlow · ${nodeName || labels.connected} (${modeTag})`.slice(0, 120)
      : `PrismFlow · ${labels.disconnected}`;
    this.tray.setToolTip(tip);

    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: labels.show, click: () => this.actions.show() },
      { label: status.running ? labels.disconnect : labels.connect, click: () => this.actions.toggleConnection() },
      {
        label: labels.routing,
        submenu: (['rule', 'global', 'direct'] as const).map((mode) => ({
          label: labels.modes[mode],
          type: 'radio',
          checked: mode === routing,
          click: () => this.actions.setRouting(mode),
        })),
      },
      { label: labels.systemProxy, type: 'checkbox', checked: proxy === 'set', click: () => this.actions.toggleSystemProxy() },
      { type: 'separator' },
      { label: labels.quit, click: () => this.actions.quit() },
    ]));
  }

  destroy(): void { this.tray.destroy(); }
}
