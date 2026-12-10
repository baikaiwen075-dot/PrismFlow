# PrismFlow Multi-Node Smart Routing, `.srs` Rule-Sets & App Updater Specification

## 1. Objectives
Upgrade PrismFlow from single-outbound routing to a rigorous, secure, v2rayN + Clash/Surge-grade multi-node intelligent routing engine while keeping zero runtime bloat and preserving our Apple iOS HIG design language (`docs/DESIGN_SYSTEM.md`).

Three core capabilities:
1. **Multi-Node Scenario Smart Routing**: Automatically route different traffic categories to different nodes or auto-fastest (`urltest`) groups simultaneously without manual switching (e.g., AI tools -> dedicated US native IP node; YouTube/Streaming -> high-speed node group with `urltest`; domestic traffic -> direct; everything else -> main active node).
2. **Curated & Custom `.srs` Binary Rule-Sets**: First-class support for official `sing-box` remote binary rule-sets (`.srs` from `SagerNet/sing-geosite` & `SagerNet/sing-geoip`) and user-added custom `.srs` rule-sets, with reliable `download_detour` and persistent cache file support.
3. **In-App Check for Updates**: Secure GitHub Releases version check button in Settings comparing semver against the configured repository, showing release notes and opening verified GitHub release links externally (never auto-executing untrusted binaries).

---

## 2. Domain Model Extensions (`packages/core/src/types.ts`)

All additions MUST be strictly backwards-compatible with existing `state.json` files and JSON backups.

### 2.1 Route Target & Scenario Rules
```ts
export type RouteTarget =
  | { type: 'proxy' }
  | { type: 'direct' }
  | { type: 'block' }
  | { type: 'node'; nodeId: string }
  | { type: 'group'; groupId: string; strategy?: 'urltest' | 'first' };

export type ScenarioPresetKey =
  | 'ai'
  | 'youtube'
  | 'streaming'
  | 'github'
  | 'telegram'
  | 'google'
  | 'custom';

export interface ScenarioRule {
  id: string;
  enabled: boolean;
  presetKey: ScenarioPresetKey;
  name: string;
  description?: string;
  /** Verified https:// .srs binary rule-set URLs */
  ruleSetUrls: string[];
  /** Optional supplementary domain suffixes merged alongside .srs sets */
  extraDomainSuffixes?: string[];
  target: RouteTarget;
  /** Lower values match first */
  priority: number;
}
```

### 2.2 Custom `RoutingRule` Enhancement
Extend existing `RoutingRule` without breaking `action: 'proxy' | 'direct' | 'block'`:
```ts
export interface RoutingRule {
  id: string;
  enabled: boolean;
  name: string;
  matchType: RuleMatchType;
  values: string[];
  action: RuleAction;
  /** Optional explicit outbound override when action === 'proxy' */
  targetNodeId?: string;
  targetGroupId?: string;
  priority: number;
}
```
Precedence when `action === 'proxy'`:
- If `targetNodeId` resolves to an existing node -> route to that node.
- Else if `targetGroupId` resolves to an existing group with >= 1 valid node -> route to that group (`urltest` if >= 2 nodes, direct node tag if 1 node).
- Else -> fallback cleanly to main `'proxy'`.

### 2.3 `AppSettings` & `PersistedState` Extensions
- On `PersistedState`:
  - `scenarios?: ScenarioRule[]` (optional for legacy JSON compatibility; normalized to `createDefaultScenarioRules()` when undefined on load!).
- On `AppSettings`:
  - `updateRepo?: string` (optional GitHub `"owner/repo"` slug, e.g. empty by default or user-editable in Settings; strictly validated against `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`).
  - `ruleSetUrlTestInterval?: string` (optional, default `'3m'` for `urltest` groups).
  - `ruleSetMirrorPrefix?: string` (optional HTTPS proxy prefix for `.srs` downloads, empty by default).
- On `SingBoxConfigOptions`:
  - `nodes?: ProxyNode[]` (all user nodes so compiler can resolve `targetNodeId` / `targetGroupId`!).
  - `groups?: SubscriptionGroup[]` (for group resolution).
  - `scenarios?: ScenarioRule[]` (enabled scenario rules to compile).
  - `cacheFilePath?: string` (optional persistent path for `experimental.cache_file` so downloaded `.srs` rule-sets are cached across restarts!).

### 2.4 Update Checker Types & `PrismBridge` Extensions
```ts
export interface ReleaseAssetInfo {
  name: string;
  size: number;
  downloadUrl: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  releaseNotes: string;
  publishedAt: string | null;
  assets: ReleaseAssetInfo[];
}
```
Add optional/standard methods on `PrismBridge`:
- `getAppVersion(): Promise<string>`
- `checkAppUpdate(repo: string): Promise<UpdateCheckResult>`
- `openExternalUrl(url: string): Promise<void>`

---

## 3. Built-In Curated `.srs` Scenario Presets (`packages/core/src/defaults.ts`)

`createDefaultScenarioRules()` provides clean, high-utility presets (all **disabled by default** so users opt in and bind their own nodes/groups intentionally, while keeping existing `bypassLan`, `bypassChina`, `blockAds` working as before):

1. **`ai` — AI 工具（OpenAI / Claude / Gemini）**
   - `ruleSetUrls`:
     - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-openai.srs`
     - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-anthropic.srs`
     - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-google-gemini.srs`
   - `extraDomainSuffixes`: `['chatgpt.com', 'openai.com', 'claude.ai', 'anthropic.com', 'gemini.google.com', 'aistudio.google.com', 'perplexity.ai']`
   - Default `target`: `{ type: 'proxy' }`
2. **`youtube` — YouTube 影音**
   - `ruleSetUrls`: `['https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-youtube.srs']`
   - Default `target`: `{ type: 'proxy' }`
3. **`streaming` — 流媒体（Netflix / Disney+ / Spotify）**
   - `ruleSetUrls`:
     - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-netflix.srs`
     - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-disney.srs`
     - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-spotify.srs`
   - Default `target`: `{ type: 'proxy' }`
4. **`github` — GitHub 与开发服务**
   - `ruleSetUrls`: `['https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-github.srs']`
   - Default `target`: `{ type: 'proxy' }`
5. **`telegram` — Telegram**
   - `ruleSetUrls`:
     - `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-telegram.srs`
     - `https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-telegram.srs`
   - Default `target`: `{ type: 'proxy' }`

---

## 4. `sing-box` 1.11–1.14 Multi-Node Compilation Invariants (`packages/core/src/singbox/compiler.ts`)

1. **Outbound / Endpoint Deduplication**:
   - Main active node ALWAYS has tag `'proxy'` (in `outbounds`, or in `endpoints` if WireGuard in `modern` schema / keepalive).
   - Any additional node referenced by an enabled `ScenarioRule` or enabled `RoutingRule` (only when `routingMode === 'rule'`) is added ONCE with deterministic safe tag `node-<index>` (or sanitized `node-<id>`), reusing `'proxy'` if `candidate.id === activeNode.id`.
   - If a referenced node fails outbound compilation (invalid/unsupported protocol options), skip it safely without crashing the entire config, and fallback to `'proxy'` if no valid nodes remain in that target.
2. **Group Auto-Fastest (`urltest`) Outbound**:
   - When a target references `{ type: 'group', groupId, strategy }`:
     - Collect all valid nodes with `node.groupId === groupId`.
     - If `0` valid nodes -> gracefully fall back to `'proxy'`.
     - If `1` valid node -> route directly to that single node's tag (avoiding needless `urltest` probe traffic!).
     - If `>= 2` valid nodes and `strategy !== 'first'`:
       - Emit a deduplicated `urltest` outbound `{ type: 'urltest', tag: 'group-<sanitizedId>', outbounds: [...memberTags], url: settings.delayTestUrl, interval: settings.ruleSetUrlTestInterval || '3m', tolerance: 50 }`!
     - If `strategy === 'first'`: route directly to the first valid node's tag.
   - **Important `sing-box 1.14` compatibility**: Verify that `urltest` outbounds referencing both standard outbounds and WireGuard endpoints pass `sing-box check -c` cleanly on `sing-box 1.14.8`!
3. **Rule Evaluation Order (`route.rules`)**:
   1. TUN `sniff` + DNS hijack (`protocol: 'dns'` when TUN enabled; `port: 53` hijack).
   2. User custom `RoutingRule[]` (when `routingMode === 'rule'`, sorted by `priority` asc) — user's explicit one-click rules ALWAYS win over presets!
   3. `bypassLan` private IP + LAN domains -> `'direct'` (when `routingMode !== 'direct'`).
   4. `blockAds` preset -> block/reject (when `routingMode === 'rule'`).
   5. Enabled `ScenarioRule[]` (when `routingMode === 'rule'`, sorted by `priority` asc):
      - Deduplicate remote `.srs` URLs across all rules & presets so identical URLs are only declared once in `route.rule_set[]`!
      - Every remote rule-set entry sets `type: 'remote'`, `format: 'binary'`, `tag`, `url` (applying validated `ruleSetMirrorPrefix` if configured), `download_detour: settings.routingMode === 'direct' ? 'direct' : 'proxy'`, `update_interval: '1d'`.
      - If a scenario has both `ruleSetUrls` and `extraDomainSuffixes`: emit a route rule for `rule_set` AND a route rule for `domain_suffix` (remember in `sing-box`, multiple conditions in a single rule object are AND-ed, NOT OR-ed! Putting `rule_set` and `domain_suffix` in the SAME rule object would require BOTH to match — ALWAYS emit separate rules for OR semantics!).
   6. `bypassChina` preset (`geosite-cn.srs`, `geoip-cn.srs`) -> `'direct'` (when `routingMode === 'rule'`).
   7. `final`: `'direct'` in direct mode, `'proxy'` otherwise.
4. **Rule-Set Cache (`experimental.cache_file`)**:
   - When `options.cacheFilePath` is provided (or `ruleSets.length > 0`), configure `experimental.cache_file: { enabled: true, ...(cacheFilePath ? { path: cacheFilePath } : {}) }`.
   - Desktop main process passes a persistent cache file path under `<userData>/runtime/cache.db` so downloaded `.srs` files survive reconnects and restart cleanly!
5. **Security Validation**:
   - Strict `isValidHttpsUrl(url)` for every `.srs` URL and `ruleSetMirrorPrefix`.
   - Strict `isValidGithubRepo(repo)` (`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`) for update checks.
   - Strict `compareSemver(a, b)` helper in `packages/core/src/utils/semver.ts`.
   - Desktop `openExternalUrl(url)` strictly allows ONLY `https://` URLs (rejects `file://`, `cmd:`, `javascript:`, arbitrary schemes!).

---

## 5. UI Design Requirements (`packages/ui`)

**MUST strictly adhere to `docs/DESIGN_SYSTEM.md`** (pure white `#FFFFFF` & Apple light gray `#EFEFF4`, iOS Toggle Switches, sliding Segmented Controls, zero neon glow, zero dark default, zero gridlines, full Android `320px–600px` + Windows `768px–1280px+` responsiveness):

1. **`RulesView.tsx` — Multi-Node Scenario Routing & `.srs` Rule-Sets**:
   - Keep the 3 routing mode cards (`规则分流` / `全局代理` / `全部直连`) and built-in quick presets (`绕过局域网` / `绕过中国大陆` / `拦截广告`).
   - Add a clean **"多节点场景分流（`.srs` 规则集）"** panel directly above Custom Rules:
     - Shows each `ScenarioRule` (AI 工具、YouTube、流媒体、GitHub、Telegram + user custom scenarios) in clean hairline-separated rows (and mobile cards on `< 768px`):
       - Left: iOS Toggle Switch (enable/disable) + Scenario Name & concise `.srs` count badge.
       - Right: Clean **Target Selector** dropdown grouped cleanly with `<optgroup>`:
         - 基础出口：`默认代理`、`直连`、`拦截`
         - 分组自动测速（`urltest`）：each group in `state.groups` (`分组自动择优 · 亚太高速组`)
         - 指定固定节点：each node in `state.nodes` (`固定节点 · US-Node-01`)
       - Action icons: Edit scenario (name, `.srs` URLs, extra domain suffixes, priority, group strategy `urltest` vs `first`) / Delete (for custom scenarios).
     - Header button: **"+ 添加规则集场景"** so users can add any custom `.srs` URL from SagerNet/MetaCubeX/etc. and bind it to any node or group!
   - Enhance **Custom Rules (`RuleEditor` & table/cards)**:
     - When `action === 'proxy'`, allow optional target selection: `默认代理` / `指定节点` / `指定分组（自动择优）`!
     - Show the resolved target name pill cleanly in the rule list!
2. **`SettingsView.tsx` — Check for Updates & `.srs` Settings**:
   - Add a crisp **"版本与更新"** card in `SettingsView`:
     - Shows current app version (`v0.1.0`) loaded via `bridge.getAppVersion()`.
     - Editable GitHub repository field (`owner/repo`, e.g., `your-name/PrismFlow`) saved in `settings.updateRepo`.
     - **"检查更新"** tactile button -> calls `bridge.checkAppUpdate(repo)` -> shows loading state, then clean Apple result banner:
       - Up to date: green pill `已是最新版本 (v0.1.0)`
       - New release found: blue highlight card showing `发现新版本 vX.Y.Z`, release date, truncated release notes, and **"前往 GitHub 下载"** button calling `bridge.openExternalUrl(result.releaseUrl)`!
       - Invalid/unconfigured repo or network error: clear helpful Chinese hint.
   - Add optional **`.srs` 规则集镜像前缀** field under Network/Rules settings (with clear placeholder/hint that leaving blank downloads through proxy automatically).
3. **`usePrism.ts`**:
   - Pass `nodes: current.nodes`, `groups: current.groups`, `scenarios: current.scenarios` into `buildSingBoxConfig(...)`!
   - Add `changeScenarios(edit)` helper that updates `scenarios` and live-restarts `sing-box` if currently running in `'rule'` mode!
   - Normalize legacy loaded state (`scenarios: persisted.scenarios ?? createDefaultScenarioRules()`) so existing users upgrade seamlessly!
   - Update `backup.ts` so `scenarios` are safely included in backup export/import validation!
