# PrismFlow v0.1.2 Field Polish & Performance Engineering Spec

This specification resolves all issues identified during v0.1.1 real-world testing on Windows 11 and Android.

---

## 1. High-Speed DNS & Anti-Risk Multi-Node Routing (`packages/core`)

### 1.1 Fix Domestic Slowdown (600–1400ms -> ~30ms) & IPv6 Stalls
Root cause in v0.1.1: `route.rules` bypassed China via `geosite-cn` / `geoip-cn`, but `dns.rules` had NO China rule — so domestic websites resolved via `1.1.1.1` through the overseas proxy, returning overseas CDN IPs and adding 300–1000ms!
Required fixes in `packages/core/src/singbox/dns.ts` & `compiler.ts`:
- Add `independent_cache: true` and `strategy: 'prefer_ipv4'` to `dns` config (eliminates 2–3s Happy Eyeballs IPv6 timeout stalls on IPv4-only / degraded-IPv6 ISPs while still allowing IPv6 when needed).
- When `settings.routingMode === 'rule'` and `settings.bypassChina` is enabled:
  - Ensure `china-geosite` rule-set (`geosite-cn.srs`) is declared in `route.rule_set` AND add a `dns.rules` entry `{ rule_set: ['china-geosite'], action: 'route', server: 'dns-direct' }` so ALL domestic Chinese domains resolve directly via `223.5.5.5` to local Chinese CDN edges!
  - Note: NEVER put `geoip-cn` inside `dns.rules` (sing-box rejects IP rule-sets in DNS domain matching; only domain rule-sets like `geosite-cn` belong in `dns.rules`!). Verify with real `sing-box 1.14.8 check -c`!
- When `settings.routingMode === 'rule'` and `settings.blockAds` is enabled:
  - Optionally reject ad domains directly at DNS level or keep route rejection cleanly verified against `sing-box 1.14.8 check -c`.
- Keep `dns.final = 'dns-remote'` (detoured through proxy) in non-direct modes so overseas & AI domains never leak to domestic ISP DNS!

### 1.2 Comprehensive Anti-Risk AI Scenario & Expanded Curated Presets
Root cause of AI dual-IP risk (Image 9) and ChatGPT/npm failures (Image 11):
- AI tools (`claude.ai`, `chatgpt.com`, `gemini.google.com`) rely on auxiliary auth, static asset, telemetry, and Cloudflare Turnstile domains. If `claude.ai` uses US IP while `challenges.cloudflare.com`, `oaistatic.com`, `oaiusercontent.com`, or `auth0.com` uses another country's default proxy, sessions see mismatched IPs (risking captcha loops or account flags).
Required upgrades in `packages/core/src/defaults.ts`:
- Expand `ai` preset (`AI 工具（OpenAI / Claude / Gemini）`):
  - `ruleSetUrls`:
    - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-openai.srs`
    - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-anthropic.srs`
    - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-google-gemini.srs`
  - Comprehensive `extraDomainSuffixes`:
    - OpenAI/ChatGPT: `openai.com`, `chatgpt.com`, `oaistatic.com`, `oaiusercontent.com`, `auth0.com`, `sora.com`
    - Anthropic/Claude: `anthropic.com`, `claude.ai`, `claude.com`, `claudeusercontent.com`, `intercom.io`, `intercomcdn.com`, `statsig.com`, `featuregates.org`
    - Google AI / Gemini / AI Studio: `gemini.google.com`, `aistudio.google.com`, `generativelanguage.googleapis.com`, `makersuite.google.com`, `deepmind.com`, `deepmind.google`, `notebooklm.google.com`, `labs.google`, `proactivebackend-pa.googleapis.com`, `alkalimakersuite-pa.clients6.google.com`
    - Other major AI tools & Turnstile consistency: `perplexity.ai`, `x.ai`, `grok.com`, `mistral.ai`, `cursor.com`, `cursor.sh`, `cursor-cdn.com`, `poe.com`, `copilot.microsoft.com`, `challenges.cloudflare.com`
- Add `google` curated preset (`Google 服务（搜索 / 账号登录）`) using `geosite-google.srs` so users logging into AI tools via Google OAuth can bind Google to the exact same US node as AI!
- Expand `github` preset (`GitHub 与开发服务`) with `extraDomainSuffixes`: `npmjs.org`, `npmjs.com`, `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `docker.io`, `docker.com`, `ghcr.io`, `gcr.io`, `crates.io` (fixing `npm` connectivity in Image 11!).
- Ensure `normalizePersistedState` safely preserves existing user scenarios while allowing "恢复默认预设" to pull the upgraded comprehensive preset list.

### 1.3 Bridge Extensions (`packages/core/src/types.ts`)
Add optional platform capabilities on `PrismBridge`:
- `relaunchAsAdmin?(): Promise<void>` (Windows: cleanly relaunches elevated & shuts down old non-admin instance)
- `captureScreenQrImages?(): Promise<string[]>` (Windows: hides app window 220ms, captures native lossless full-res PNGs across all screens via `desktopCapturer`, restores & focuses window)
- `scanNativeQr?(mode: 'camera' | 'gallery'): Promise<string | null>` (Android: launches native full-screen CameraX+ZXing scanner or native gallery ZXing decoder)

---

## 2. Windows Desktop Polish (`apps/desktop`)

### 2.1 Reliable Windows 11 Taskbar + Window + Tray 4-State Color Change
Root cause of Image 12: Passing a raw 32×32 bitmap to `window.setIcon()` updated `ICON_SMALL` (title bar) while Windows 11 Taskbar kept the cached `ICON_BIG` blue icon.
Fix:
- Build/generate genuine multi-resolution `.ico` files (`16, 32, 48, 256`px PNG-in-ICO) for ALL 4 states (`idle.ico` `#007AFF`, `core.ico` `#34C759`, `proxy.ico` `#FF3B30`, `tun.ico` `#AF52DE`) in `apps/desktop/scripts/build.mjs` -> `dist/icons/{idle,core,proxy,tun}.ico` (plus `dist/icon.ico` copied from `idle.ico` for `electron-builder.yml`).
- In `TrayManager` & `apps/desktop/src/main/index.ts`:
  - Call `window.setIcon(icoPath)` using the **file path** to the multi-size `.ico` (so Win32 `WM_SETICON` updates BOTH `ICON_BIG` taskbar and `ICON_SMALL` title bar!).
  - ALSO call `window.setOverlayIcon(badgeImage, label)` on Windows (crisp 16×16 colored status dot badge when connected: red for System Proxy, purple for TUN, green for core-only; `null` when disconnected) so even pinned Windows 11 taskbar icons show live status color unambiguously!

### 2.2 Seamless "Run as Administrator" Single-Instance Handover & One-Click Elevation
Root cause of Image 1: Old non-admin instance stayed hidden in the tray and hijacked `requestSingleInstanceLock()` when the user clicked "Run as Administrator".
Fix:
- Add `--elevated` detection in `apps/desktop/src/main/index.ts` (and check `checkAdminPrivileges()`):
  - When a second instance starts with `--elevated` (or is elevated while the primary instance is NOT elevated): pass `--takeover-elevated` in `argv`; the old non-admin instance receives `second-instance`, detects `--takeover-elevated`, and **immediately quits cleanly**, while the new elevated instance retries `requestSingleInstanceLock()` up to 3s and smoothly becomes the active elevated primary instance!
- Implement `relaunchAsAdmin()` IPC method on Windows: spawns an elevated copy of the current executable (`process.execPath`, preserving `process.argv.slice(1)` + `'--takeover-elevated'`) via PowerShell `Start-Process -Verb RunAs`, and cleanly quits the current non-admin instance once launch succeeds!

### 2.3 v2rayN-Grade Windows Screen QR Capture (`captureScreenQrImages`)
Root cause of Image 8: Window wasn't hidden before screen capture and `getDisplayMedia` compressed video blurred dense QR codes on single display.
Fix in `apps/desktop/src/main/index.ts`:
- Implement `captureScreenQrImages()`:
  1. Remember whether `window` was visible/minimized; call `window.hide()` and wait `220ms` so the desktop behind PrismFlow is completely unobstructed.
  2. Query `screen.getAllDisplays()` and `desktopCapturer.getSources({ types: ['screen'], thumbnailSize: maxNativeSize })` (capped safely at `3840x2160` per display) to capture crisp lossless PNG data URLs for EVERY display.
  3. In `finally`, immediately restore (`window.show(); window.focus()`) so the window pops right back up just like v2rayN!

---

## 3. Android Native Upgrades & Seamless APK Upgrades (`apps/android` & `.github/workflows/release.yml`)

### 3.1 v2rayNG-Style Native Full-Screen CameraX + ZXing QR Scanner (`QrScanActivity.kt`)
- Add Apache-2.0 zero-GMS dependencies to `apps/android/android/app/build.gradle.kts`:
  - `androidx.camera:camera-core:1.4.1`
  - `androidx.camera:camera-camera2:1.4.1`
  - `androidx.camera:camera-lifecycle:1.4.1`
  - `androidx.camera:camera-view:1.4.1`
  - `com.google.zxing:core:3.5.3`
- Implement `QrScanActivity.kt` (registered in `AndroidManifest.xml`):
  - Crisp white top toolbar (`#FFFFFF`, dark ink `#111111`, respecting status bar insets): Back arrow `←`, title `扫描二维码`, **Flashlight toggle icon**, and **Gallery image picker icon** (matching Image 4 v2rayNG layout in PrismFlow's clean Apple aesthetic!).
  - Full-screen native `PreviewView` with continuous hardware autofocus, tap-to-focus, pinch-to-zoom, translucent dark scrim + centered square viewfinder with crisp green (`#34C759`) corner brackets!
  - Background `ImageAnalysis` analyzer decoding QR codes via `ZXing MultiFormatReader` (supporting normal & inverted QR codes), instant brief vibration + returns decoded text via `setResult(RESULT_OK, intent)`!
  - Gallery button (and `mode == "gallery"` direct launch) opens Android Photo Picker (`ActivityResultContracts.GetContent("image/*")`), downscales bitmap safely to `<= 1600px`, decodes with `ZXing` (normal + inverted), and returns decoded text cleanly!
- Expose `@PluginMethod fun scanNativeQr(call: PluginCall)` in `ProxyBridgePlugin.kt` handling runtime `CAMERA` permission + launching `QrScanActivity` via `@ActivityCallback`!

### 3.2 v2rayNG-Style Android Foreground Notification (`ProxyVpnService.kt`)
- Pass active `nodeName` and `language` into `ProxyVpnService` on start/restart (stored in service prefs so tile & restart preserve them!).
- Notification title: **active node name** (e.g. `US-Node-01`, fallback `PrismFlow`), subtitle: `已连接` / `Connected`.
- Two action buttons matching Image 7:
  1. **`停止`** (`Stop`) -> stops VPN service cleanly.
  2. **`服务重启`** (`Restart`) -> triggers `ACTION_RESTART`, restarting `LibboxAdapter` cleanly in-place without losing VPN permission!

### 3.3 Fix Android APK Signature Conflict on Upgrades (`build.gradle.kts` & `release.yml`)
Root cause of Image 2: GitHub Actions generated a random new debug keystore on every run.
Fix:
- In `apps/android/android/app/build.gradle.kts`:
  - Configure `signingConfigs.create("release")` reading `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` from environment variables when present, attaching to `buildTypes.release` (`isMinifyEnabled = false` so Capacitor/Libbox reflection stays 100% safe!).
- In `.github/workflows/release.yml`:
  - Check if secret `ANDROID_KEYSTORE_BASE64` is configured:
    - If YES: decode base64 keystore to temp file, build `:app:assembleRelease`, publish `PrismFlow-android.apk` (permanent consistent signature -> seamless in-place upgrades forever!).
    - If NO (e.g. forks before secrets are added): build `:app:assembleDebug` and publish `PrismFlow-android-debug.apk` with a clear log note.

---

## 4. UI Refinements (`packages/ui`)

Strictly preserve `docs/DESIGN_SYSTEM.md` (`#FFFFFF` + `#EFEFF4`, zero neon, zero dark default, zero mobile overflow at `360px` & `1280px`):
1. **NodesView — Simplify to Single Authoritative Latency Test + Anxiety-Free Green Colors (Image 5)**:
   - Remove redundant `TCPing` table column and `TCPing` toolbar button (keep **「测试真连接延迟」** and **「测试网速」**, and sort options: 名称 / 协议 / 真连接延迟 / 下载速度).
   - Update `<Latency>` color scale:
     - `value >= 0 && value < 1000` -> calm reassuring **green (`pill metric good`)** (like v2rayN, eliminating delay anxiety!)
     - `value >= 1000` -> warm amber (`pill metric warning`)
     - `value < 0` -> `超时` (`pill metric neutral`)
   - Update Windows Screen QR button & `Ctrl+S`: if `bridge.captureScreenQrImages` is available, call it (window hides briefly, captures all screens losslessly, pops back up, decodes with `decodeQrFromImageBlob`!) with fallback to `captureAndDecodeScreenQr()`.
   - Update Android QR button: if `bridge.scanNativeQr` is available, clicking **「扫描二维码」** directly launches the native full-screen v2rayNG-style camera scanner (which already has the Gallery & Flashlight buttons inside it!).
2. **Windows Elevation UX (Image 1)**:
   - In `SettingsView` (Windows section, when `admin === false`) AND in the `adminRequired` toast/banner: show a clean **"以管理员身份重启"** button calling `bridge.relaunchAsAdmin?.()`!
3. **Version Bump**: Bump workspace & Android version from `0.1.1` -> `0.1.2` (`versionCode = 3`, `versionName = "0.1.2"`).
