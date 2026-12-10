import type { AppSettings, PersistedState, ProxyNode, RoutingRule, ScenarioRule } from './types.js';
import { isUdpOnlyProtocol } from './utils/nodes.js';

export const MANUAL_GROUP_ID = 'manual';
export const DEFAULT_UPDATE_REPO = 'baikaiwen075-dot/PrismFlow';

export function createDefaultSettings(): AppSettings {
  return {
    mixedPort: 10808,
    clashApiPort: 19090,
    allowLan: false,
    routingMode: 'rule',
    bypassLan: true,
    bypassChina: false,
    blockAds: false,
    ruleSetUrlTestInterval: '3m',
    systemProxyMode: 'keep',
    tunEnabled: false,
    tunStack: 'mixed',
    tunMtu: 9000,
    dnsRemote: 'https://1.1.1.1/dns-query',
    dnsDirect: 'https://223.5.5.5/dns-query',
    fakeIpEnabled: false,
    updateRepo: DEFAULT_UPDATE_REPO,
    delayTestUrl: 'http://www.gstatic.com/generate_204',
    delayTestTimeoutMs: 5000,
    delayTestConcurrency: 8,
    speedTestUrl: 'https://speed.cloudflare.com/__down?bytes=10485760',
    speedTestTimeoutMs: 15000,
    speedTestConcurrency: 2,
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

function isScenario(value: unknown): value is ScenarioRule {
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

export function normalizePersistedState(raw: unknown): PersistedState {
  const initial = createInitialState();
  if (!isRecord(raw) || !Array.isArray(raw.nodes) || !Array.isArray(raw.groups) ||
    !Array.isArray(raw.rules) || !isRecord(raw.settings) ||
    !(raw.activeNodeId === null || typeof raw.activeNodeId === 'string')) return initial;
  return {
    ...initial,
    nodes: (raw.nodes as ProxyNode[]).map((node) =>
      node?.metrics?.tcpingMs != null && isUdpOnlyProtocol(node.protocol)
        ? { ...node, metrics: { ...node.metrics, tcpingMs: null } }
        : node),
    groups: raw.groups,
    rules: raw.rules,
    activeNodeId: raw.activeNodeId,
    scenarios: Array.isArray(raw.scenarios) ? raw.scenarios.filter(isScenario) : initial.scenarios,
    settings: {
      ...initial.settings, ...raw.settings,
      updateRepo: (typeof raw.settings.updateRepo === 'string' && raw.settings.updateRepo.trim()) || DEFAULT_UPDATE_REPO,
      perAppProxy: { ...initial.settings.perAppProxy, ...(isRecord(raw.settings.perAppProxy) ? raw.settings.perAppProxy : {}) },
      webdavSync: { ...initial.settings.webdavSync, ...(isRecord(raw.settings.webdavSync) ? raw.settings.webdavSync : {}) },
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
