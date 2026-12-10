# PrismFlow Implementation Plan

## Phase 1 — Core Engine (`packages/core`)
**Deliverables:**
- Full TypeScript types (`ProxyNode`, `SubscriptionGroup`, `RoutingRule`, `AppSettings`, `TestProgress`, `PrismBridge`, `PersistedState`).
- Universal share-link parser & serializer for:
  - `vless://` (Vision, Reality, WS, gRPC, HTTPUpgrade, TCP)
  - `vmess://` (v2rayN Base64 JSON + standard URI)
  - `trojan://` (TLS, Reality, WS, gRPC)
  - `ss://` (SIP002 + legacy Base64 + plugin params)
  - `hy2://` / `hysteria2://` (obfs, sni, insecure, bandwidth)
  - `tuic://` (uuid, password, congestion_control, udp_relay_mode, alpn)
  - `wg://` / `wireguard://`, `socks://`, `http://`
- Multi-format subscription importer:
  - Auto-detect Base64 URI list, plain URI list, SIP008 JSON, Clash/Mihomo YAML (`proxies:`), and sing-box JSON (`outbounds:`).
  - Parse `subscription-userinfo` headers (`upload`, `download`, `total`, `expire`).
- `sing-box` JSON configuration compiler:
  - Runtime config generator (DNS, Mixed inbound, optional TUN inbound, outbound node, direct/block/dns outbounds, routing rules for `rule`/`global`/`direct`, Clash API).
  - Batch probe config generator for concurrent real-delay & download-speed testing.
- Node management utilities: deduplication, regex filtering, multi-key sorting (delay, speed, protocol, name), invalid-node filtering, default settings & starter state factory.
- Comprehensive Vitest unit test suite covering all parsers, Clash YAML conversion, sing-box config generation, probe config generation, and node management helpers.

**Acceptance Criteria:**
- `npm run typecheck` and `npm test` pass with 100% green tests in `packages/core`.

---

## Phase 2 — Responsive Multi-Platform UI (`packages/ui`)
**Deliverables:**
- React 19 + TypeScript + Vite + Tailwind CSS app with dark/light theme support and Chinese/English i18n (default `zh-CN`).
- Responsive shell:
  - Desktop (`>= 768px`): sleek collapsible sidebar + top status bar (Connect/Disconnect, active node, Routing Mode, System Proxy toggle, TUN toggle).
  - Mobile (`< 768px`): clean bottom navigation + touch-friendly cards/drawers.
- Views:
  1. **Dashboard (概览)**: Connection status card, real-time upload/download throughput sparkline chart, session traffic totals, quick mode switcher, active node summary.
  2. **Nodes (节点列表 — v2rayN-style power table)**:
     - Group tabs (All / Subscription groups / Manual), search & protocol filter.
     - Multi-select checkboxes + toolbar: **导入剪贴板 / 手动添加 / TCPing 测速 / 测试真连接延迟 / 测试网速(下载测速) / 按延迟排序 / 按网速排序 / 去重 / 清理无效节点 / 停止测试**.
     - Live color-coded latency badges (green `<150ms`, amber `<400ms`, red `>=400ms`, gray timeout) and speed badges (`MB/s`), plus per-node actions (Connect, Share URI/QR modal, Edit, Duplicate, Delete).
  3. **Subscriptions (订阅管理)**: Add/Edit/Delete subscriptions, Update One / Update All, regex include/exclude filters, traffic usage progress bar & expiry date display.
  4. **Routing Rules (分流规则)**: Mode selector (`rule`/`global`/`direct`), preset toggles (Bypass LAN, Bypass CN, Block Ads), visual custom rule CRUD + priority ordering.
  5. **Connections & Logs (连接与日志)**: Live active connections table (host, destination, rule, chain, upload/download) with **One-Click "Add Direct/Proxy/Block Rule"** button + real-time searchable log viewer.
  6. **Settings & Core (设置与内核)**: Ports, DNS, FakeIP, Delay/Speed Test URL & concurrency settings, Windows System Proxy / TUN settings, Android Per-App Proxy selector, Core status & one-click `sing-box` download UI, WebDAV sync config, Theme & Language.
- Browser fallback mock bridge (`createBrowserMockBridge`) so the entire UI can be previewed, tested, and interacted with directly via `vite` even outside Electron/Android.

**Acceptance Criteria:**
- `npm run typecheck` and `npm run build` succeed cleanly in `packages/ui` with zero TypeScript or bundler errors.

---

## Phase 3 — Windows Desktop App (`apps/desktop`)
**Deliverables:**
- Electron main process + secure context-isolated preload bridge exposing `window.prismBridge`.
- `CoreProcessManager`: spawns/stops `sing-box.exe`, streams stdout/stderr logs, manages temporary config files, auto-restarts on config update.
- `ClashApiClient`: connects to `sing-box` Clash API (`/traffic`, `/logs`, `/connections`, `DELETE /connections/:id`).
- `ProbeRunner` (real v2rayN-style testing):
  - Native Node.js `net.Socket` concurrent **TCPing** tester.
  - Ephemeral `sing-box` multi-port **Real Connection Delay (真连接延迟)** tester using Node `http`/`https` proxy tunnel to `delayTestUrl`.
  - Ephemeral `sing-box` **Download Speed (测试网速)** streaming tester measuring real MB/s with live progress callbacks & `AbortController` cancellation.
- `WindowsSystemProxy`: Registry + WinINET `InternetSetOptionW` refresher with clean restoration on quit/signal.
- `CoreDownloader`: Queries official `SagerNet/sing-box` GitHub Releases API, downloads & extracts `sing-box.exe` into user app-data directory with progress reporting.
- `TrayManager`: Windows system tray icon & context menu.
- `StateStore`: JSON persistence under `%APPDATA%/PrismFlow/` (never inside repo).
- `electron-builder` configuration for Windows portable `.zip` and NSIS installer `.exe`.
- Unit tests for desktop services (probe port allocation, system proxy command builder, Clash API parsing, state store).

**Acceptance Criteria:**
- `npm run typecheck`, `npm test`, and `npm run build` succeed across the entire workspace (`core`, `ui`, `desktop`).

---

## Phase 4 — Android Native Shell, CI/CD & Documentation (`apps/android`, `.github`, `README.md`)
**Deliverables:**
- `apps/android`:
  - Capacitor config pointing to built UI assets (`../../packages/ui/dist`) + Android bridge adapter connecting `packages/ui` to the native `ProxyBridge` plugin.
  - Complete Android Gradle project structure (`settings.gradle.kts`, `build.gradle.kts`, `app/build.gradle.kts`, `AndroidManifest.xml`).
  - Native Kotlin implementation:
    - `ProxyVpnService.kt` (`VpnService` in `:vpn` process, TUN setup, per-app allow/disallow + self-exclusion, foreground notification, live state broadcast).
    - `LibboxAdapter.kt` (clean bridge wrapper around `sing-box` `libbox` API with compile-safe reflection/interface fallback notes and download script `scripts/fetch-libbox.ps1` & `.sh`).
    - `ProxyTileService.kt` (Android Quick Settings Tile).
    - `ProxyBridgePlugin.kt` (Capacitor plugin exposing `startProxy`, `stopProxy`, `getCoreStatus`, `getInstalledApps`, `setPerAppProxy`, `testTcping`, `fetchSubscription`).
    - `MainActivity.kt` registering the custom plugin.
- `.github/workflows/ci.yml`: Automated typecheck, unit tests, UI build, and desktop build on push/PR.
- `.github/workflows/release.yml`: Automated tag-triggered multi-platform release workflow building Windows portable/installer artifacts and Android APK (fetching pinned `libbox.aar` in CI) with SHA256 checksums.
- Polished bilingual-friendly `README.md` (with architecture overview, screenshots/features section, local dev guide, core setup instructions, security & privacy policy, GPL-3.0 license notice).

**Acceptance Criteria:**
- Full workspace `npm run typecheck`, `npm test`, and `npm run build` pass.
- Clean `git status` with zero secrets, zero binaries, and clean structure ready to push to GitHub.
