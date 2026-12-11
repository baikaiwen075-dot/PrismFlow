# PrismFlow v0.1.4 — All-Protocol Throughput, Android TUN & Proxy-Aware Networking Spec

## 1. All-Protocol Throughput Optimizations (`packages/core`)

### 1.1 New & Updated Defaults (`types.ts`, `defaults.ts`)
- `bypassChina`: default **`true`** (aligning with v2rayN `V4-绕过大陆` out of the box).
- `hysteria2DefaultUpMbps`: default **`100`** (`0` disables default Brutal and falls back to QUIC BBR).
- `hysteria2DefaultDownMbps`: default **`100`** (`0` disables default Brutal and falls back to QUIC BBR).
- `androidTunMtu`: default **`1500`** (avoids 5G cellular UDP/TCP fragmentation stalls caused by jumbo `9000` MTU on mobile radios while desktop keeps `tunMtu: 9000`; user-configurable in Settings on Android!).
- **Legacy upgrade migration in `normalizePersistedState(raw)`**:
  - Migrate legacy `speedTestUrl === 'https://speed.cloudflare.com/__down?bytes=10485760'` to `'https://speed.cloudflare.com/__down?bytes=52428800'` (50 MB) and legacy default `speedTestConcurrency === 2` when URL was the legacy 10 MB URL → `1`, while preserving any custom user URL/concurrency!
  - Default `hysteria2DefaultUpMbps` to `100`, `hysteria2DefaultDownMbps` to `100`, `androidTunMtu` to `1500` when absent.

### 1.2 Protocol-by-Protocol Outbound & Parser Optimizations (`outbound.ts`, `uri.ts`, `compiler.ts`)
1. **Hysteria2 (`protocol === 'hysteria2'`)**:
   - In `uri.ts`: parse `upmbps`, `upMbps`, `up_mbps`, `up` and `downmbps`, `downMbps`, `down_mbps`, `down` (handling optional `Mbps`/`mbps` suffix like `100mbps` cleanly!).
   - In `outbound.ts`: `buildOutboundFromNode(node, tag, defaults?)` applies fallback `up_mbps` / `down_mbps` from `defaults?.hysteria2DefaultUpMbps` / `defaults?.hysteria2DefaultDownMbps` (when > 0 and per-node `upMbps`/`downMbps` is unset) so Hysteria2 activates **Brutal congestion control** automatically (matching v2rayN!). If per-node value is set, per-node value wins; if default is `0` and node is unset, omit so `sing-box` uses BBR.
2. **TUIC (`protocol === 'tuic'`)**:
   - In `uri.ts`: also accept `cc` alias for `congestion_control` and `udp-relay-mode` for `udp_relay_mode`.
   - In `outbound.ts`: default `congestion_control` to **`node.congestionControl || 'bbr'`** (fixes `sing-box`'s slow default `cubic`!) and `udp_relay_mode` to **`node.udpRelayMode || 'native'`**!
3. **VLESS (`protocol === 'vless'`)**:
   - Set `packet_encoding: 'xudp'` by default (verified `exit 0` in `sing-box 1.14.8` both with and without `flow: 'xtls-rprx-vision'`), dramatically accelerating UDP/QUIC/HTTP3/gaming traffic over VLESS.
4. **VMess (`protocol === 'vmess'`)**:
   - Set `packet_encoding: 'xudp'` alongside `security: 'auto'` and `alter_id: 0` (modern AEAD).
5. **gRPC Transport (`VLESS` / `VMess` / `Trojan` over gRPC)**:
   - Add `idle_timeout: '15s'` and `ping_timeout: '15s'` to gRPC transport config so idle HTTP/2 streams stay warm and recover fast instead of hanging 30s.
6. **Probe Batch Config Parity (`buildProbeBatchConfig`)**:
   - Accept optional `hysteria2DefaultUpMbps` and `hysteria2DefaultDownMbps` in `ProbeBatchConfigOptions` and pass them into `buildOutboundFromNode`, so speed tests & delay tests run with the **EXACT SAME** Hysteria2 Brutal / TUIC BBR / VLESS xudp optimizations as live connections!
   - Add `strategy: 'prefer_ipv4'` to probe DNS (`modern` schema) so domain-based CDN/WS nodes don't stall on slow IPv6 during testing.
7. **Android TUN MTU (`compiler.ts`)**:
   - When `platform === 'android'`, use `settings.androidTunMtu ?? 1500` for the TUN inbound `mtu` (desktop keeps `settings.tunMtu`).

---

## 2. Proxy-Aware Networking & High-Buffer Probes (`apps/desktop` & `apps/android`)

### 2.1 Desktop Smart Proxy-Aware HTTP (`apps/desktop/src/main/services/networkClient.ts`)
- **Problem:** Node.js `fetch()` completely ignores Windows System Proxy, causing `checkAppUpdate`, `downloadCore`, and `fetchSubscription` to fail with `TypeError: fetch failed` even when v2rayN or PrismFlow System Proxy is active!
- **Fix:** Create a clean, tested helper (`networkClient.ts`) used by `checkAppUpdate`, `downloadCore`, and `fetchSubscription`:
  1. If PrismFlow's own `sing-box` core is running on `127.0.0.1:mixedPort`, attempt via local proxy (`createProxyClient(mixedPort)` / Electron session proxy) first!
  2. Otherwise use **Electron `net.fetch`** (Chromium network stack — **automatically honors Windows System Proxy** whether v2rayN, Clash, or PrismFlow set it!), falling back cleanly to global `fetch` when running outside Electron (e.g. Vitest).
  3. Keep strict security checks (HTTPS-only for GitHub API/assets, redirect limits, timeouts, no credential leaks).

### 2.2 High-Buffer Speed Probes (`proxyHttp.ts`, `probeRunner.ts`, `NodeProbes.kt`)
- Desktop `proxyHttp.ts`: set `socket.setNoDelay(true)` and `{ highWaterMark: 256 * 1024 }` on HTTP/HTTPS requests/sockets so high-speed links (>100 Mbps) aren't throttled by 16 KB default Node stream buffers.
- Desktop `probeRunner.ts`: pass `hysteria2DefaultUpMbps` & `hysteria2DefaultDownMbps` from `settings` into `buildProbeBatchConfig`.
- Android `NodeProbes.kt`: increase download read buffer from `32 KB` to `64 KB`; also ensure `capacitorBridge.ts` passes `hysteria2DefaultUpMbps` / `hysteria2DefaultDownMbps` into `buildProbeBatchConfig`!

### 2.3 Android Proxy-Aware Updates & Subscriptions (`ProxyBridgePlugin.kt`)
- When `ProxyVpnService.status(context).optBoolean("running")` is true (remember Android excludes PrismFlow itself from VPN to prevent routing loops!), `checkAppUpdate` and `fetchSubscription` read `mixedPort` from `state.json` (default `10808`) and attempt the connection through `Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", mixedPort))` first, falling back to `Proxy.NO_PROXY` if local proxy fails!

---

## 3. UI Polish (`packages/ui`)
- **Protocol Bandwidth & Acceleration Settings (`SettingsView.tsx`)**:
  - Add clean Apple-style fields for **Hysteria2 默认上行带宽 (Mbps)** and **Hysteria2 默认下行带宽 (Mbps)** (default `100` / `100`, `0` = 使用 BBR 拥塞控制) with concise helper caption explaining Brutal vs BBR, and confirm TUIC BBR & VLESS/VMess XUDP are enabled automatically.
- **Android TUN Controls & Dashboard Status Fix (`SettingsView.tsx`, `DashboardView.tsx`, `ProxyControls.tsx`)**:
  - Expose **TUN 协议栈 (`mixed` / `gvisor` / `system`)** and **Android TUN MTU (`1500` / `9000` / custom)** in Android Settings (previously hidden inside desktop-only Windows panel!).
  - Fix Android `DashboardView.tsx`: on Android (`platform === 'android'`), show accurate VPN TUN status (**「已启用（Android VPN）」** when connected / **「连接时自动启用」** when idle) instead of misleading disabled toggle `已禁用`!
- **Version Bump to `0.1.4`** across all workspace `package.json`, `package-lock.json`, and `apps/android/android/app/build.gradle.kts` (`versionCode = 5`, `versionName = "0.1.4"`).
