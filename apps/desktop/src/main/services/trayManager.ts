import { Menu, nativeImage, Tray } from 'electron';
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

function loadIcon(state: TrayColorState) {
  return nativeImage.createFromPath(join(__dirname, `icon-${state}.png`));
}

export class TrayManager {
  private readonly tray: Tray;
  private readonly icons: Record<TrayColorState, Electron.NativeImage> = {
    idle: loadIcon('idle'),
    core: loadIcon('core'),
    proxy: loadIcon('proxy'),
    tun: loadIcon('tun'),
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

  getWindowIcon(state: TrayColorState): Electron.NativeImage { return this.icons[state]; }

  destroy(): void { this.tray.destroy(); }
}
