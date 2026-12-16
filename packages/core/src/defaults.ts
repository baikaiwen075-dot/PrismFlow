import type { AppSettings, PersistedState, ProxyNode, RoutingRule, ScenarioRule } from './types.js';
import { normalizeNodeOptions } from './utils/node-options.js';
import { isUdpOnlyProtocol } from './utils/nodes.js';
import { geoRuleSetKey, resolveRuleSetSourceUrl } from './utils/semver.js';

export const MANUAL_GROUP_ID = 'manual';
export const DEFAULT_UPDATE_REPO = 'baikaiwen075-dot/PrismFlow';
export const CURRENT_ROUTING_PRESET_VERSION = 2;
export const DEFAULT_AD_RULE_SET_URL = 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-category-ads-all.srs';
const LEGACY_SPEED_TEST_URL = 'https://speed.cloudflare.com/__down?bytes=10485760';

// Shared by traffic and DNS rules, independent of the remote China rule-set cache.
export const GOOGLE_PROXY_DOMAINS = Object.freeze([
  'googleapis.cn', 'gstatic.cn', 'google.cn', 'g.cn', 'xn--ngstr-lra8j.com',
  'dl.google.com', 'dl-ssl.google.com', 'googlezip.net', 'pki.goog',
  'gvt1.com', 'gvt2.com', 'gvt3.com', 'ggpht.com', 'googleusercontent.com',
  'googleapis.com', 'gstatic.com', 'play.google.com', 'android.clients.google.com', '1e100.net',
]);

export const CHINA_DIRECT_FALLBACK_DOMAINS = Object.freeze([
  '.cn',
  'douyin.com', 'douyincdn.com', 'douyinpic.com', 'douyinvod.com', 'douyinliving.com', 'douyinstatic.com',
  'bytedance.com', 'byteimg.com', 'bytescm.com', 'bytegoofy.com', 'zijieapi.com', 'snssdk.com', 'pstatp.com', 'toutiao.com', 'amemv.com', 'ixigua.com',
  'volces.com', 'volccdn.com', 'volcengine.com', 'ibytedtos.com', 'bytetos.com', 'bytednsdoc.com',
  'byteacctimg.com', 'byteeffecttos.com', 'toutiaovod.com', 'toutiaostatic.com', 'toutiaopage.com',
  'zjcdn.com', 'bdurl.net', 'jinritemai.com', 'ecombdapi.com', 'ecombdimg.com', 'douyinfe.com',
  'qq.com', 'weixin.qq.com', 'wechat.com', 'tenpay.com', 'qpic.cn', 'gtimg.cn',
  'alipay.com', 'alipayobjects.com', 'taobao.com', 'tmall.com', 'alicdn.com', 'alibaba.com', 'aliyun.com',
  'mi.com', 'miui.com', 'xiaomi.com', 'xiaomi.net', 'huawei.com', 'hicloud.com', 'oppo.com', 'heytapmobi.com', 'honor.com',
  'coloros.com', 'heytapimage.com', 'heytapdl.com', 'oppomobile.com', 'allawnos.com',
  'vivo.com', 'iqoo.com', 'vmall.com', 'dbankcdn.com', 'hihonor.com',
  'kuaishou.com', 'yximgs.com', 'kwimgs.com', 'myqcloud.com', 'qcloud.com', 'gtimg.com',
  'baidu.com', 'bdstatic.com', 'bilibili.com', 'bilivideo.com', 'hdslb.com', 'zhihu.com', '163.com', '126.net',
  'jd.com', '360buyimg.com', 'meituan.com', 'meituan.net', 'dianping.com', 'xiaohongshu.com', 'xhscdn.com',
  'weibo.com', 'sinaimg.cn', 'pinduoduo.com', 'yangkeduo.com', 'amap.com', 'autonavi.com',
  'didiglobal.com', 'udache.com', 'ctrip.com',
]);

export function defaultAdRuleSetUrls(source?: AppSettings['ruleSetSource']): string[] {
  return [resolveRuleSetSourceUrl(DEFAULT_AD_RULE_SET_URL, source)];
}

export const DELAY_TEST_PRESETS = [
  { name: 'Google', url: 'https://www.gstatic.com/generate_204' },
  { name: 'Cloudflare', url: 'http://cp.cloudflare.com/generate_204' },
  { name: 'Microsoft', url: 'http://www.msftconnecttest.com/connecttest.txt' },
  { name: 'Amazon Web Services', url: 'https://checkip.amazonaws.com' },
  { name: 'Ubuntu', url: 'http://connectivity-check.ubuntu.com' },
  { name: 'Firefox', url: 'http://detectportal.firefox.com/success.txt' },
] as const;

export const SPEED_TEST_PRESETS = [
  { name: 'Cloudflare 50 MB', url: 'https://speed.cloudflare.com/__down?bytes=52428800' },
  { name: 'Cloudflare 100 MB', url: 'https://speed.cloudflare.com/__down?bytes=104857600' },
  { name: 'CacheFly 50 MB', url: 'https://cachefly.cachefly.net/50mb.test' },
  { name: 'Hetzner Ashburn 100 MB', url: 'https://ash-speed.hetzner.com/100MB.bin' },
  { name: 'Hetzner Singapore 100 MB', url: 'https://sin-speed.hetzner.com/100MB.bin' },
] as const;

export const RULE_SET_SOURCES = [
  { id: 'sagernet', name: 'SagerNet' },
  { id: 'metacubex', name: 'MetaCubeX' },
  { id: 'jsdelivr', name: 'jsDelivr' },
] as const satisfies ReadonlyArray<{ id: NonNullable<AppSettings['ruleSetSource']>; name: string }>;

export const COMMUNITY_AD_RULE_SETS = [
  {
    name: 'anti-AD',
    url: 'https://raw.githubusercontent.com/privacy-protection-tools/anti-ad.github.io/master/docs/anti-ad-sing-box.srs',
  },
] as const;

export function createDefaultSettings(): AppSettings {
  return {
    mixedPort: 10808,
    clashApiPort: 19090,
    allowLan: false,
    routingMode: 'rule',
    bypassLan: true,
    bypassChina: true,
    blockAds: false,
    blockWebRtcStun: true,
    blockQuic: true,
    ruleSetSource: 'sagernet',
    ruleSetUpdateInterval: '1d',
    ruleSetUrlTestInterval: '3m',
    systemProxyMode: 'keep',
    tunEnabled: false,
    tunStack: 'mixed',
    tunMtu: 9000,
    androidTunMtu: 1400,
    ipv6Enabled: false,
    hysteria2DefaultUpMbps: 100,
    hysteria2DefaultDownMbps: 100,
    dnsRemote: 'https://1.1.1.1/dns-query',
    dnsDirect: 'https://223.5.5.5/dns-query',
    fakeIpEnabled: false,
    updateRepo: DEFAULT_UPDATE_REPO,
    delayTestUrl: 'http://www.gstatic.com/generate_204',
    delayTestTimeoutMs: 5000,
    delayTestConcurrency: 8,
    speedTestUrl: SPEED_TEST_PRESETS[0].url,
    speedTestTimeoutMs: 15000,
    speedTestConcurrency: 1,
    theme: 'system',
    language: 'zh-CN',
    perAppProxy: { mode: 'all', packages: [] },
    webdavSync: { enabled: false, endpoint: '', username: '', remotePath: '/prismflow.json' },
  };
}

export function createDefaultRules(): RoutingRule[] {
  return [];
}

export function createDefaultScenarioRules(): ScenarioRule[] {
  const geosite = (category: string) =>
    `https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-${category}.srs`;
  const presets = [
    {
      presetKey: 'ai', name: 'AI 工具（OpenAI / Claude / Gemini）',
      ruleSetUrls: ['openai', 'anthropic', 'google-gemini'].map(geosite),
      extraDomainSuffixes: [
        'openai.com', 'chatgpt.com', 'oaistatic.com', 'oaiusercontent.com', 'auth0.com', 'sora.com',
        'anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com', 'intercom.io', 'intercomcdn.com',
        'statsig.com', 'featuregates.org',
        'gemini.google.com', 'aistudio.google.com', 'generativelanguage.googleapis.com', 'makersuite.google.com',
        'deepmind.com', 'deepmind.google', 'notebooklm.google.com', 'labs.google',
        'proactivebackend-pa.googleapis.com', 'alkalimakersuite-pa.clients6.google.com',
        'perplexity.ai', 'x.ai', 'grok.com', 'mistral.ai', 'cursor.com', 'cursor.sh', 'cursor-cdn.com',
        'poe.com', 'copilot.microsoft.com', 'challenges.cloudflare.com',
      ],
    },
    { presetKey: 'youtube', name: 'YouTube 影音', ruleSetUrls: [geosite('youtube')] },
    { presetKey: 'streaming', name: '流媒体（Netflix / Disney+ / Spotify）',
      ruleSetUrls: ['netflix', 'disney', 'spotify'].map(geosite) },
    {
      presetKey: 'github', name: 'GitHub 与开发服务', ruleSetUrls: [geosite('github')],
      extraDomainSuffixes: [
        'npmjs.org', 'npmjs.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
        'docker.io', 'docker.com', 'ghcr.io', 'gcr.io', 'crates.io',
      ],
    },
    { presetKey: 'telegram', name: 'Telegram', ruleSetUrls: [geosite('telegram'),
      'https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-telegram.srs'] },
    { presetKey: 'google', name: 'Google 服务（搜索 / 账号登录）', ruleSetUrls: [geosite('google')] },
  ] as const satisfies ReadonlyArray<Omit<ScenarioRule, 'id' | 'priority' | 'target' | 'enabled'>>;
  return presets.map((preset, index) => ({
    ...preset, id: preset.presetKey, enabled: false, target: { type: 'proxy' }, priority: index + 1,
  }));
}

export function createInitialState(): PersistedState {
  return {
    nodes: [],
    groups: [{
      id: MANUAL_GROUP_ID,
      name: 'Manual',
      enabled: true,
      autoUpdateIntervalHours: 0,
      lastUpdatedAt: null,
    }],
    rules: createDefaultRules(),
    scenarios: createDefaultScenarioRules(),
    routingPresetVersion: CURRENT_ROUTING_PRESET_VERSION,
    settings: createDefaultSettings(),
    activeNodeId: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function isScenario(value: unknown): value is ScenarioRule {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string' ||
    typeof value.enabled !== 'boolean' || typeof value.priority !== 'number' || !Number.isFinite(value.priority) ||
    typeof value.presetKey !== 'string' ||
    !['ai', 'youtube', 'streaming', 'github', 'telegram', 'google', 'custom'].includes(value.presetKey) ||
    !isStringArray(value.ruleSetUrls) ||
    (value.extraDomainSuffixes !== undefined && !isStringArray(value.extraDomainSuffixes)) ||
    (value.description !== undefined && typeof value.description !== 'string') ||
    !isRecord(value.target)) return false;
  const { type, nodeId, groupId, strategy } = value.target;
  return type === 'proxy' || type === 'direct' || type === 'block' ||
    (type === 'node' && typeof nodeId === 'string') ||
    (type === 'group' && typeof groupId === 'string' &&
      (strategy === undefined || strategy === 'first' || strategy === 'urltest'));
}

function scenarioRuleSetKey(url: string): string {
  try {
    const { pathname } = new URL(url);
    return geoRuleSetKey(pathname) ?? url;
  } catch {
    return url;
  }
}

function mergeScenarioPresets(saved: ScenarioRule[], defaults: ScenarioRule[]): ScenarioRule[] {
  const defaultsByKey = new Map(defaults.map((preset) => [preset.presetKey, preset]));
  const scenarios = saved.map((scenario) => {
    const preset = defaultsByKey.get(scenario.presetKey);
    if (!preset) return scenario;
    const keys = new Set(scenario.ruleSetUrls.map(scenarioRuleSetKey));
    const addedUrls = preset.ruleSetUrls.filter((url) => !keys.has(scenarioRuleSetKey(url)));
    const domains = scenario.extraDomainSuffixes ?? [];
    const domainKeys = new Set(domains.map((domain) => domain.trim().toLowerCase()));
    const addedDomains = preset.extraDomainSuffixes?.filter((domain) => !domainKeys.has(domain));
    return {
      ...scenario,
      ruleSetUrls: [...scenario.ruleSetUrls, ...addedUrls],
      ...(addedDomains?.length ? { extraDomainSuffixes: [...domains, ...addedDomains] } : {}),
    };
  });
  const presetKeys = new Set(saved.map((scenario) => scenario.presetKey));
  const ids = new Set(saved.map((scenario) => scenario.id));
  let priority = saved.length ? saved.reduce((max, scenario) => Math.max(max, scenario.priority), -Infinity) : 0;
  for (const preset of defaults) {
    if (presetKeys.has(preset.presetKey)) continue;
    let id = preset.id;
    for (let suffix = 2; ids.has(id); suffix++) id = `${preset.id}-${suffix}`;
    ids.add(id);
    scenarios.push({ ...preset, id, priority: ++priority });
  }
  return scenarios;
}

function normalizeProbeUrls(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => {
    if (typeof item !== 'string') return [];
    const url = item.trim();
    if (!/^https?:\/\//i.test(url)) return [];
    try {
      const { username, password } = new URL(url);
      return username || password ? [] : [url];
    } catch {
      return [];
    }
  });
}

function readIntegerInRange(value: unknown, min: number, max = Infinity): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

function sanitizeAdRuleSetUrls(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => {
    if (typeof item !== 'string') return [];
    try {
      const key = geoRuleSetKey(new URL(item).pathname);
      if (key === 'geosite-cn' || key === 'geoip-cn') return [];
    } catch {
      // Keep non-URL entries for upstream validation to handle.
    }
    return [item];
  });
}

function normalizePerAppProxy(value: unknown): AppSettings['perAppProxy'] {
  const { mode, packages } = isRecord(value) ? value : {};
  const names = Array.isArray(packages)
    ? packages.map((name) => typeof name === 'string' ? name.trim() : '').filter(Boolean)
    : [];
  return { mode: mode === 'include' || mode === 'exclude' ? mode : 'all', packages: [...new Set(names)] };
}

export function normalizePersistedState(raw: unknown): PersistedState {
  const initial = createInitialState();
  if (!isRecord(raw) || !Array.isArray(raw.nodes) || !Array.isArray(raw.groups) ||
    !Array.isArray(raw.rules) || !isRecord(raw.settings) ||
    !(raw.activeNodeId === null || typeof raw.activeNodeId === 'string')) return initial;
  const { settings } = raw;
  const legacySpeedTestUrl = settings.speedTestUrl === LEGACY_SPEED_TEST_URL;
  const presetVersion = typeof raw.routingPresetVersion === 'number' && Number.isInteger(raw.routingPresetVersion)
    ? raw.routingPresetVersion : 0;
  const parsedAndroidMtu = readIntegerInRange(settings.androidTunMtu, 576, 65535);
  const { password, lastSyncedAt, ...webdavSync } = isRecord(settings.webdavSync) ? settings.webdavSync : {};
  const cleanedAdRuleSetUrls = sanitizeAdRuleSetUrls(settings.adRuleSetUrls);
  return {
    ...initial,
    nodes: (raw.nodes as ProxyNode[]).map((saved) => {
      if (!saved) return saved;
      const node = normalizeNodeOptions(saved);
      return node.metrics?.tcpingMs != null && isUdpOnlyProtocol(node.protocol)
        ? { ...node, metrics: { ...node.metrics, tcpingMs: null } }
        : node;
    }),
    groups: raw.groups,
    rules: raw.rules,
    activeNodeId: raw.activeNodeId,
    // Only v1 added scenario matchers. Replaying that migration would undo user deletions.
    scenarios: Array.isArray(raw.scenarios)
      ? (presetVersion >= 1
        ? raw.scenarios.filter(isScenario)
        : mergeScenarioPresets(raw.scenarios.filter(isScenario), initial.scenarios ?? []))
      : initial.scenarios,
    routingPresetVersion: CURRENT_ROUTING_PRESET_VERSION,
    settings: {
      ...initial.settings, ...settings,
      ...(cleanedAdRuleSetUrls !== undefined ? { adRuleSetUrls: cleanedAdRuleSetUrls } : {}),
      updateRepo: (typeof settings.updateRepo === 'string' && settings.updateRepo.trim()) || DEFAULT_UPDATE_REPO,
      blockWebRtcStun: typeof settings.blockWebRtcStun === 'boolean' ? settings.blockWebRtcStun : true,
      blockQuic: typeof settings.blockQuic === 'boolean' ? settings.blockQuic : true,
      ruleSetSource: RULE_SET_SOURCES.find(({ id }) => id === settings.ruleSetSource)?.id ?? 'sagernet',
      ruleSetUpdateInterval: settings.ruleSetUpdateInterval === '3d' || settings.ruleSetUpdateInterval === '7d'
        ? settings.ruleSetUpdateInterval : '1d',
      customDelayTestUrls: normalizeProbeUrls(settings.customDelayTestUrls),
      customSpeedTestUrls: normalizeProbeUrls(settings.customSpeedTestUrls),
      androidTunMtu: (presetVersion < 2 && parsedAndroidMtu === 1500
        ? initial.settings.androidTunMtu : parsedAndroidMtu) ?? initial.settings.androidTunMtu,
      ipv6Enabled: typeof settings.ipv6Enabled === 'boolean' ? settings.ipv6Enabled : false,
      hysteria2DefaultUpMbps: readIntegerInRange(settings.hysteria2DefaultUpMbps, 0) ?? initial.settings.hysteria2DefaultUpMbps,
      hysteria2DefaultDownMbps: readIntegerInRange(settings.hysteria2DefaultDownMbps, 0) ?? initial.settings.hysteria2DefaultDownMbps,
      ...(legacySpeedTestUrl && {
        speedTestUrl: initial.settings.speedTestUrl,
        ...(settings.speedTestConcurrency === 2 && { speedTestConcurrency: initial.settings.speedTestConcurrency }),
      }),
      perAppProxy: normalizePerAppProxy(settings.perAppProxy),
      webdavSync: {
        ...initial.settings.webdavSync, ...webdavSync,
        ...(typeof password === 'string' ? { password } : {}),
        ...(lastSyncedAt === null || (typeof lastSyncedAt === 'number' && Number.isFinite(lastSyncedAt))
          ? { lastSyncedAt } : {}),
      },
    },
  };
}

const byteUnits = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';

  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < byteUnits.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 2)} ${byteUnits[unit]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}
