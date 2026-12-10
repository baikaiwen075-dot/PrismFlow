import { Menu, nativeImage, Tray } from 'electron';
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

// Electron nativeImage Bitmap uses BGRA byte order on Windows.
const STATE_BGRA: Record<TrayColorState, readonly [number, number, number, number]> = {
  idle: [0xff, 0x7a, 0x00, 0xff],  // Apple Blue   #007AFF (disconnected)
  core: [0x59, 0xc7, 0x34, 0xff],  // Apple Green  #34C759 (core running only)
  proxy: [0x30, 0x3b, 0xff, 0xff], // Apple Red    #FF3B30 (system proxy active, v2rayN style)
  tun: [0xde, 0x52, 0xaf, 0xff],   // Apple Purple #AF52DE (TUN mode active)
};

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

function buildTrayIcon(state: TrayColorState) {
  const size = 32;
  const pixels = Buffer.alloc(size * size * 4);
  const background = Buffer.from(STATE_BGRA[state]);
  const glyph = Buffer.from([0xff, 0xff, 0xff, 0xff]);
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const cornerX = Math.max(0, 7 - x, x - 24);
      const cornerY = Math.max(0, 7 - y, y - 24);
      if (cornerX ** 2 + cornerY ** 2 > 36) continue;
      const distance = Math.abs(x - 15.5);
      const outer = y >= 6 && y <= 24 && distance <= (y - 5) * 0.54;
      const inner = y >= 13 && y <= 20 && distance <= (y - 12) * 0.54;
      (outer && !inner ? glyph : background).copy(pixels, (y * size + x) * 4);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

export class TrayManager {
  private readonly tray: Tray;
  private readonly icons: Record<TrayColorState, Electron.NativeImage> = {
    idle: buildTrayIcon('idle'),
    core: buildTrayIcon('core'),
    proxy: buildTrayIcon('proxy'),
    tun: buildTrayIcon('tun'),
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
