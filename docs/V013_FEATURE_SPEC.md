# PrismFlow v0.1.3 — Engineering Specification (Speed, Privacy, Sync, Rulesets & Polish)

## 1. Root-Cause Fixes & Enhancements (`packages/core`)

### 1.1 Built-in Scenario Auto-Sync on Upgrade (`defaults.ts`)
- **Bug:** Existing Windows installations upgrading from `v0.1.1` to `v0.1.2` kept their old saved `scenarios` array verbatim because `normalizePersistedState()` only used `createDefaultScenarioRules()` when `raw.scenarios` was not an array. Thus Windows never received the new `google` preset or expanded `ai`/`github` domains.
- **Fix:** In `normalizePersistedState(raw)`:
  - Start from valid `raw.scenarios.filter(isScenario)`.
  - For every built-in preset `def` in `createDefaultScenarioRules()`:
    - If no existing scenario has `presetKey === def.presetKey`: append `{ ...def, priority: maxPriority + 1 }` (keeping `enabled: false`, `target: { type: 'proxy' }`).
    - If an existing scenario matches `presetKey === def.presetKey`: **preserve** the user's `id`, `name`, `enabled`, `target`, `priority`, `description`, and any custom URLs/domains they added, while **unioning** any newly added default `ruleSetUrls` (matching by filename/category suffix so mirror/source switches don't duplicate) and newly added default `extraDomainSuffixes`.
  - Keep `parseBackup()` compatible with older backups (do not reject when `normalizePersistedState` appends newly introduced built-in presets!).

### 1.2 New Settings Schema & Defaults (`types.ts`, `defaults.ts`)
- `speedTestConcurrency`: default **`1`** (was `2`, which split home bandwidth across concurrent downloads and halved reported MB/s compared to v2rayN).
- `speedTestUrl`: default **`https://speed.cloudflare.com/__down?bytes=52428800`** (50 MB; avoids 10 MB finishing during TCP/QUIC slow-start).
- Add preset catalogs & custom lists in `core` exports (`DELAY_TEST_PRESETS`, `SPEED_TEST_PRESETS`, `RULE_SET_SOURCES`):
  - `DELAY_TEST_PRESETS`:
    - `https://www.gstatic.com/generate_204`
    - `http://cp.cloudflare.com/generate_204`
    - `http://www.msftconnecttest.com/connecttest.txt`
    - `https://checkip.amazonaws.com`
    - `http://connectivity-check.ubuntu.com`
    - `http://detectportal.firefox.com/success.txt`
  - `SPEED_TEST_PRESETS`:
    - `https://speed.cloudflare.com/__down?bytes=52428800` (Cloudflare 50 MB)
    - `https://speed.cloudflare.com/__down?bytes=104857600` (Cloudflare 100 MB)
    - `https://cachefly.cachefly.net/50mb.test` (CacheFly 50 MB)
    - `https://ash-speed.hetzner.com/100MB.bin` (Hetzner US 100 MB)
    - `https://sin-speed.hetzner.com/100MB.bin` (Hetzner SG 100 MB)
  - Optional user custom URL lists on `AppSettings`: `customDelayTestUrls?: string[]`, `customSpeedTestUrls?: string[]`.
- `blockWebRtcStun?: boolean` (default **`true`**): prevents WebRTC UDP STUN leaks (including domestic Chinese STUN servers like `*:3478` that would otherwise bypass via `geoip-cn`).
- `ruleSetSource?: 'sagernet' | 'metacubex' | 'jsdelivr'` (default `'sagernet'`):
  - `'sagernet'`: `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-*.srs` & `sing-geoip/rule-set/geoip-*.srs`.
  - `'metacubex'`: `https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/*.srs` & `geo/geoip/*.srs`.
  - `'jsdelivr'`: `https://cdn.jsdelivr.net/gh/SagerNet/sing-geosite@rule-set/geosite-*.srs` & `SagerNet/sing-geoip@rule-set/geoip-*.srs` (fast CDN mirror!).
- `ruleSetUpdateInterval?: '1d' | '3d' | '7d'` (default `'1d'`): compiled into every remote `route.rule_set[].update_interval`.
- `webdavSync`: add optional `password?: string` and `lastSyncedAt?: number | null` to `WebDavSyncConfig`. **Security rule:** `exportBackup(state, true)` (sanitized export) MUST ALWAYS strip `webdavSync.password`, `endpoint`, `username`!

### 1.3 `sing-box` Compiler & High-Speed Routing Fixes (`compiler.ts`, `dns.ts`)
1. **Fix `bypassLan` AND-rule bug:** Currently `{ ip_is_private: true, ...LAN_DOMAINS, action: 'route', outbound: 'direct' }` combines IP + domain in one rule (logical AND in `sing-box`!). Split into TWO separate rules: `{ ...LAN_DOMAINS, ...routeTo('direct') }` and `{ ip_is_private: true, ...routeTo('direct') }`.
2. **Universal protocol sniffing:** Emit `{ action: 'sniff' }` (not restricted only to `tun-in`) so `mixed-in` also sniffs TLS/HTTP/STUN cleanly.
3. **Anti-WebRTC STUN Leak rules (`blockWebRtcStun !== false`):** In `rule` and `global` modes (when `routingMode !== 'direct'`), emit BEFORE `bypassChina`:
   - `{ protocol: 'stun', ...block(modern) }`
   - `{ network: 'udp', port: [3478, 5349, 19302], ...block(modern) }`
   (Verified `exit 0` with real `sing-box 1.14.8 check -c`!)
4. **Separate `geosite-cn` (domain) from `geoip-cn` (IP):** Keep domain-based `geosite-cn` separate from `geoip-cn` so domain requests match fast without forcing unnecessary DNS lookups, and apply `ruleSetSource` URL rewriting cleanly for known SagerNet `geosite-*.srs` / `geoip-*.srs` URLs while leaving custom user `.srs` URLs untouched (still honoring `ruleSetMirrorPrefix` if configured).
5. **Fast IPv4-preferred outbound DNS resolver:** In `modern` schema (`sing-box 1.13+`), set `route.default_domain_resolver: { server: 'dns-direct', strategy: 'prefer_ipv4' }` (verified `exit 0` on real `sing-box 1.14.8`!) to eliminate dual-stack IPv6 timeout stalls on outbound dials.
6. **Enhanced optional ad-block presets:** Allow users to manage `adRuleSetUrls` (defaulting to `geosite-category-ads-all.srs`, with easy one-click addition of community `.srs` lists like `anti-AD` `https://raw.githubusercontent.com/privacy-protection-tools/anti-ad.github.io/master/docs/anti-ad-sing-box.srs` or custom `.srs` URLs).

### 1.4 Bridge Contract Additions (`types.ts`)
Add optional methods to `PrismBridge`:
- `webdavTest?(config: WebDavSyncConfig): Promise<{ ok: boolean; status?: number; message?: string }>`
- `webdavUpload?(config: WebDavSyncConfig, payload: string): Promise<{ ok: boolean; syncedAt: number }>`
- `webdavDownload?(config: WebDavSyncConfig): Promise<{ payload: string }>`
- `getRuleSetCacheInfo?(): Promise<{ exists: boolean; sizeBytes: number; updatedAt: number | null }>`
- `refreshRuleSetCache?(): Promise<void>`
- `syncNativeTheme?(theme: AppSettings['theme']): Promise<void>`

---

## 2. Windows Desktop Fixes & Services (`apps/desktop`)

### 2.1 Accurate Steady-State Speed Test (`probeRunner.ts`)
- Measurement window: cap active download reading at `Math.min(timeoutMs, 8000)` ms (or `timeoutMs` if shorter) so large 50MB/100MB test files stop promptly without wasting bandwidth.
- Warm-start exclusion (like v2rayN): track chunks with timestamps; once download runs > `2000ms`, compute steady-state `bytesPerSecond` from bytes downloaded **after the first `1200ms`** of TCP/QUIC slow-start ramp-up! If download finishes in <= `2000ms`, use overall `bytesDownloaded / elapsed`. Always compute 500ms sliding `peakBytesPerSecond`.

### 2.2 Full-Color Windows 11 Taskbar Icon (Zero Tiny Dot!) (`trayManager.ts`, `index.ts`)
- **Problem:** In `v0.1.2`, `window.setIcon(icoPath)` turned the title bar red, but Windows 11 Taskbar kept the Start Menu shortcut's blue icon and only showed our small red overlay dot.
- **Fix:**
  - Remove the small overlay dot (`window.setOverlayIcon(null, '')`).
  - Pass the full-color state `.ico` file path to BOTH `window.setIcon(icoPath)` AND Windows `window.setAppDetails({ appId: `net.prismflow.desktop.state.${state}`, appIconPath: icoPath, appIconIndex: 0, relaunchDisplayName: 'PrismFlow', ...(app.isPackaged ? { relaunchCommand: `"${process.execPath}"` } : {}) })`!
  - Because `appId` changes per color state (`idle` / `core` / `proxy` / `tun`) with its own `appIconPath` pointing to the unpacked 4-resolution `.ico` file (`resources/icons/{state}.ico`), Windows 11 Taskbar immediately switches the **ENTIRE taskbar icon** to full blue / green / red / purple — matching v2rayN!

### 2.3 Native WebDAV Sync Service (`apps/desktop/src/main/services/webdavSync.ts`)
- Supports HTTPS (and localhost/LAN HTTP for self-hosted NAS/Alist) with HTTP Basic Auth (`Authorization: Basic ...`).
- `webdavTest`: sends `PROPFIND` (Depth: 0) or `OPTIONS` / `HEAD` to verify credentials and endpoint reachability.
- `webdavUpload`: ensures parent directory exists (best-effort `MKCOL` if needed, ignoring `405`/`301`), then `PUT` UTF-8 JSON with `Content-Type: application/json; charset=utf-8`.
- `webdavDownload`: `GET` JSON payload (bounded to 16 MB max size, 20s timeout, zero credential leakage in logs/errors).

### 2.4 Rule-Set Cache Refresh & Native Theme Sync (`apps/desktop/src/main/index.ts`)
- `getRuleSetCacheInfo()`: stats `join(runtime, 'cache.db')` returning `{ exists, sizeBytes, updatedAt }`.
- `refreshRuleSetCache()`: removes `cache.db` (if core is running, restarts active core cleanly after deleting `cache.db` so `sing-box` immediately re-downloads fresh `.srs` rule-sets!).
- `syncNativeTheme(theme)`: sets `nativeTheme.themeSource = theme` (`'light' | 'dark' | 'system'`).

---

## 3. Android Fixes & Native WebDAV (`apps/android`)

### 3.1 First-Connect Notification Race Fix (`MainActivity.kt`, `ProxyBridgePlugin.kt`, `ProxyVpnService.kt`)
- Request `POST_NOTIFICATIONS` permission cleanly when `startProxy` begins (before or alongside VPN start).
- Add `ProxyVpnService.REFRESH_NOTIFICATION` action: in `MainActivity.onRequestPermissionsResult` when `POST_NOTIFICATIONS` is granted and VPN is already running, immediately notify `ProxyVpnService` to re-post the active notification so it appears instantaneously without requiring disconnect/reconnect!

### 3.2 Steady-State Speed Test (`NodeProbes.kt`)
- Match desktop 8s steady-state warm-window algorithm: cap download duration at `minOf(timeout, 8_000)` ms, exclude the first `1_200` ms slow-start ramp when total download duration > `2_000` ms, and report accurate steady-state `bytesPerSecond`.

### 3.3 Native WebDAV & Cache Info (`WebDavClient.kt`, `ProxyBridgePlugin.kt`)
- Implement lightweight `HttpURLConnection`-based `WebDavClient.kt` supporting `webdavTest` (`PROPFIND`/`OPTIONS`), `webdavUpload` (`PUT` + best-effort `MKCOL`), and `webdavDownload` (`GET`, bounded 16 MB).
- Implement `getRuleSetCacheInfo` and `refreshRuleSetCache` (inspecting/clearing `cache.db` in app files/cache dir).

---

## 4. UI Upgrades (`packages/ui` — Strictly Preserving Apple HIG `#FFFFFF` × `#EFEFF4` Aesthetic)

### 4.1 Instant Theme & Language Switching + True `system` Dark Mode (`index.css`, `SettingsView.tsx`, `usePrism.ts`)
- In `index.css`: add `@media (prefers-color-scheme: dark) { :root[data-theme="system"] { ... } }` using the existing clean Apple neutral dark tokens (zero neon). Keep explicit `light` pure `#FFFFFF` × `#EFEFF4`.
- In `SettingsView.tsx`: selecting `theme` or `language` applies & persists immediately via `changeSettings({ theme })` / `changeSettings({ language })` and calls `bridge.syncNativeTheme?.(theme)`.
- In `usePrism.ts`: UI-only setting changes (`theme`, `language`, `delayTestUrl`, `delayTestTimeoutMs`, `delayTestConcurrency`, `speedTestUrl`, `speedTestTimeoutMs`, `speedTestConcurrency`, `customDelayTestUrls`, `customSpeedTestUrls`, `updateRepo`, `webdavSync`) MUST save immediately **without restarting the active `sing-box` proxy**!

### 4.2 Karing-Style Delay & Speed Test Pickers (`SettingsView.tsx` + new `TestUrlPickerModal.tsx`)
- Clean clickable rows in Settings for **延迟检测** (`URL` / `超时时长` / `并发数量`) and **测速设置** (`测速 URL` / `超时时长` / `并发数量`).
- Clicking the URL row opens an Apple-style picker sheet/modal listing all built-in presets + user custom URLs with a blue active highlight + **`+ 添加自定义 URL`** input (and delete button for custom entries).

### 4.3 v2rayNG-Style Backup, Restore, Repair & WebDAV Sync (`SettingsView.tsx` + `WebDavModal.tsx`)
- Clean Apple-styled **「备份 & 还原」** section with:
  1. **备份配置** (Export JSON file, with optional「脱敏导出」toggle)
  2. **分享配置** (Copy JSON to clipboard or invoke Web Share API)
  3. **还原配置** (Import JSON file with confirmation)
  4. **修复配置存储** (Cleans orphan node/group target references, removes stale metric anomalies, merges missing built-in scenario presets, deduplicates IDs, and saves cleanly)
  5. **WebDAV 云同步** (Endpoint, Username, Password masked input, Remote Path, **测试连接**, **上传备份到云端**, **从云端还原配置**, showing last sync timestamp)

### 4.4 v2rayNG-Style Ruleset & Resource Manager (`RulesView.tsx` + `RuleSetManager.tsx` + `ScenarioRouting.tsx`)
- Add **`防 WebRTC 泄露`** switch (`blockWebRtcStun`) right in `RulesView` Presets bar (next to `绕过局域网`, `绕过中国大陆`, `拦截广告`).
- Add a clean **「规则集与资源管理」** card in `RulesView`:
  - **规则集来源** selector (`SagerNet 官方` / `MetaCubeX 社区全量` / `jsDelivr CDN 加速`)
  - **自动更新周期** selector (`每天 (1d)` / `每 3 天 (3d)` / `每周 (7d)`)
  - **广告拦截规则集** quick manager (shows current `.srs` URLs + one-click add `anti-AD` community `.srs` or custom `.srs` URL + delete)
  - Active `.srs` resource list + cache status (size & last updated time) + **「立即更新规则集」** button (calls `refreshRuleSetCache()`).
- Fix `ScenarioRouting.tsx` localized labels to cover `google` and `telegram` too!
