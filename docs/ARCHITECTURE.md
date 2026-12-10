# PrismFlow Architecture Specification

## 1. Design Philosophy
PrismFlow merges two proven user experiences into a single cross-platform codebase:
1. **v2rayN-grade power workflow**: Universal share links, multi-format subscriptions, group tabs, batch node testing (**TCPing**, **Real Connection Delay / 真连接延迟**, **Download Speed Test / 测试网速**), batch sorting/deduplication/cleanup, and granular routing control.
2. **Modern cross-platform UX**: Clean dark/light responsive dashboard, live throughput sparkline, active connections inspector with one-click rule creation, and consistent behavior across **Windows** and **Android**.

## 2. Core Engine Strategy (`sing-box`)
- Single primary core: **`sing-box`** (v1.11+ JSON configuration schema), wrapped behind a `CoreEngineAdapter` interface so future cores (e.g., Xray/mihomo) can be plugged in later without rewriting UI or storage.
- Local Clash-compatible API (`experimental.clash_api`) enabled on loopback (`127.0.0.1:<port>`) with a random per-session secret for real-time `/traffic`, `/connections`, and `/logs` streaming.

## 3. Core Data Models (`packages/core`)

### 3.1 `ProxyNode`
Supported protocol types:
- `vless` (uuid, flow, encryption, transport, tls/reality)
- `vmess` (uuid, alterId, security, transport, tls)
- `trojan` (password, transport, tls/reality)
- `shadowsocks` (`ss`: method, password, plugin, pluginOpts)
- `hysteria2` (`hy2`: password, obfs, obfsPassword, upMbps, downMbps, tls)
- `tuic` (uuid, password, congestionControl, udpRelayMode, zeroRttHandshake, tls)
- `wireguard` (`wg`: privateKey, peerPublicKey, preSharedKey, localAddress, reserved, mtu)
- `socks` (username, password, version)
- `http` (username, password, tls)

Common fields on every `ProxyNode`:
- `id: string`
- `name: string`
- `protocol: ProxyProtocol`
- `server: string`
- `port: number`
- `groupId: string`
- `rawUri?: string`
- `tls?: TlsSettings` (`enabled`, `serverName`, `insecure`, `alpn`, `fingerprint`, `reality?: { publicKey, shortId }`)
- `transport?: TransportSettings` (`type: 'tcp' | 'ws' | 'grpc' | 'http' | 'httpupgrade'`, `path`, `host`, `serviceName`, `headers`)
- `metrics?: NodeMetrics` (`tcpingMs?: number | null`, `realDelayMs?: number | null`, `speedMbps?: number | null`, `lastTestedAt?: number`)
- `createdAt: number`
- `updatedAt: number`

### 3.2 `SubscriptionGroup`
- `id`, `name`, `url?`, `enabled`, `autoUpdateIntervalHours`, `lastUpdatedAt`, `userAgent?`, `filterRegex?`, `excludeRegex?`, `usage?: { upload, download, total, expire }` (parsed from `subscription-userinfo` HTTP header).

### 3.3 `RoutingRule` & Routing Modes
- Modes: `'rule' | 'global' | 'direct'`
- Visual custom rules (`id`, `enabled`, `name`, `matchType`: `'domain' | 'domain_suffix' | 'domain_keyword' | 'ip_cidr' | 'process_name' | 'port'`, `values: string[]`, `action`: `'proxy' | 'direct' | 'block'`, `priority: number`).
- Built-in presets: Bypass LAN & Private IP, Bypass Mainland China (configurable SRS rule-sets / domain rules), Block Ads (optional toggle).

### 3.4 `AppSettings`
- `mixedPort` (default `10808`), `clashApiPort` (default `19090`), `allowLan` (default `false`)
- `routingMode` (`'rule' | 'global' | 'direct'`)
- `systemProxyMode` (`'clear' | 'set' | 'keep'`)
- `tunEnabled` (default `false`), `tunStack` (`'system' | 'gvisor' | 'mixed'`), `tunMtu` (default `9000`)
- `dnsRemote` (`https://1.1.1.1/dns-query`), `dnsDirect` (`https://223.5.5.5/dns-query`), `fakeIpEnabled`
- `delayTestUrl` (`https://www.gstatic.com/generate_204`), `delayTestTimeoutMs` (`5000`), `delayTestConcurrency` (`8`)
- `speedTestUrl` (`https://speed.cloudflare.com/__down?bytes=10485760`), `speedTestTimeoutMs` (`15000`), `speedTestConcurrency` (`2`)
- `theme` (`'system' | 'dark' | 'light'`), `language` (`'zh-CN' | 'en-US'`)
- `perAppProxy` (Android: `{ mode: 'all' | 'include' | 'exclude', packages: string[] }`)
- `webdavSync` (`{ enabled: boolean, endpoint: string, username: string, remotePath: string }` — password stored separately in OS/local secure storage, never exported in plain backups unless explicitly requested)

## 4. Platform Bridge Contract (`PrismBridge`)
The UI communicates exclusively through an async TypeScript interface `PrismBridge`:
- **Lifecycle**: `getPlatformInfo()`, `getCoreStatus()`, `startProxy(nodeId, configJson, settings)`, `stopProxy()`, `restartProxy(...)`
- **State Persistence**: `loadState()`, `saveState(state)`
- **Subscriptions**: `fetchSubscription(url, userAgent?)` (returns `{ body, userInfoHeader }`)
- **Node Testing (v2rayN-style)**:
  - `testTcping(nodes, timeoutMs, concurrency)` + streaming progress callback
  - `testRealDelay(nodes, settings)` (runs ephemeral `sing-box` multi-inbound/outbound config, sends real HTTP GET to `delayTestUrl` through each node's proxy port, returns TTFB ms or `-1` on failure)
  - `testDownloadSpeed(nodes, settings)` (streams `speedTestUrl` through each node's proxy port, reports MB/s + peak + progress, supports `cancelTests()`)
  - `cancelTests()`
- **System Integration**:
  - Windows: `setSystemProxy(mode, host, port, bypass)`, `checkAdminPrivileges()`, `downloadCore(version?)`, `getCoreVersion()`
  - Android: `getInstalledApps()`, `setPerAppProxy(config)`
- **Live Telemetry**:
  - Subscribe to traffic ticks (`{ upBps, downBps, upTotal, downTotal }`), log lines (`{ level, message, timestamp }`), and active connections (`getConnections()`, `closeConnection(id)`, `closeAllConnections()`).
- **Clipboard**: `readClipboard()`, `writeClipboard(text)`

## 5. Multi-Node Real Delay & Speed Test Mechanics (Desktop)
To replicate v2rayN's reliability and speed:
1. Build an ephemeral `sing-box` JSON config mapping each target node `i` (up to batch size) to a unique loopback mixed inbound `127.0.0.1:<ephemeralPort_i>` routed strictly to outbound `node_i`.
2. Start a temporary `sing-box` child process with this probe config and wait until its ports are ready.
3. Run a bounded concurrency pool:
   - **Real Delay**: HTTP/HTTPS request to `delayTestUrl` routed through `http://127.0.0.1:<ephemeralPort_i>`, measuring elapsed ms until HTTP response headers arrive.
   - **Download Speed**: Stream bytes from `speedTestUrl` through `http://127.0.0.1:<ephemeralPort_i>` up to timeout or completion, computing `bytesDownloaded / elapsedSeconds` in MB/s.
4. Emit per-node progress events immediately to the UI so users see live results row-by-row.
5. Support instant cancellation (`AbortController`) and guaranteed cleanup of the temporary `sing-box` process and temp config file.

## 6. Windows Integration (`apps/desktop`)
- Electron main process owns `sing-box.exe` child process, test runner, and Windows System Proxy controller.
- System Proxy writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` (`ProxyEnable`, `ProxyServer`, `ProxyOverride`) and invokes WinINET `InternetSetOptionW` (`INTERNET_OPTION_SETTINGS_CHANGED` + `INTERNET_OPTION_REFRESH`) via PowerShell P/Invoke so browsers apply changes immediately.
- Crash-safe cleanup: hook `before-quit`, `SIGINT`, `SIGTERM`, and record previous proxy state so stopping or quitting restores clean settings.
- System Tray: displays active node, routing mode toggle, system proxy toggle, Show/Hide window, Quit.
- Core Manager: downloads official `SagerNet/sing-box` Windows amd64/arm64 release archive from GitHub Releases into `%APPDATA%/PrismFlow/bin/sing-box.exe` (never stored in the Git repository).

## 7. Android Integration (`apps/android`)
- Capacitor hosts the built `packages/ui` bundle and exposes `ProxyBridgePlugin.kt`.
- `ProxyVpnService.kt` runs in an isolated `:vpn` process, extends `android.net.VpnService`, builds a TUN `ParcelFileDescriptor`, excludes `context.packageName` (plus per-app rules), starts a foreground service notification with quick-disconnect action, and delegates packet handling to `LibboxAdapter.kt` (`io.nekohasekai.libbox`).
- `ProxyTileService.kt` provides an Android Quick Settings tile for one-tap connect/disconnect.
- Gradle configuration loads `libbox.aar` from `apps/android/android/app/libs/` (fetched during CI or local setup script, excluded from Git).
