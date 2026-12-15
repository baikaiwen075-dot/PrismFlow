import { describe, expect, it } from 'vitest';
import { createDefaultRules, createDefaultSettings, createInitialState, DEFAULT_UPDATE_REPO, formatBytes, formatSpeed, MANUAL_GROUP_ID, normalizePersistedState } from '../defaults.js';
import type { ProxyNode } from '../types.js';
import { deduplicateNodes, filterNodes, isUdpOnlyProtocol, removeInvalidNodes, sortNodes } from '../utils/nodes.js';

type VlessNode = Extract<ProxyNode, { protocol: 'vless' }>;

function node(id: string, fields: Partial<VlessNode> = {}): VlessNode {
  return {
    id,
    name: id,
    protocol: 'vless',
    uuid: '00000000-0000-4000-8000-000000000001',
    server: 'example.com',
    port: 443,
    groupId: MANUAL_GROUP_ID,
    createdAt: 1,
    updatedAt: 1,
    ...fields,
  };
}

describe('deduplicateNodes', () => {
  it('prefers successful tests and then faster latency over recency', () => {
    const older = node('older', { metrics: { realDelayMs: 25 } });
    const recent = node('recent', { server: 'EXAMPLE.COM', updatedAt: 10, metrics: { realDelayMs: 45 } });
    const failed = node('failed', { metrics: { realDelayMs: -1 }, updatedAt: 11 });

    expect(deduplicateNodes([failed, recent, older])).toEqual([older]);
  });

  it('uses the newest entry when test quality is tied and preserves endpoint order', () => {
    const older = node('older', { metrics: { tcpingMs: null } });
    const newer = node('newer', { updatedAt: 2 });
    const other = node('other', { port: 8443 });
    expect(deduplicateNodes([older, other, newer])).toEqual([newer, other]);
  });

  it('preserves distinct credentials, transport paths, and TLS settings on one endpoint', () => {
    const nodes = [
      node('base'),
      node('account', { uuid: '00000000-0000-4000-8000-000000000002' }),
      node('ws', { transport: { type: 'ws', path: '/node' } }),
      node('other-ws', { transport: { type: 'ws', path: '/other' } }),
      node('tls', { tls: { enabled: true, serverName: 'sni.example.com' } }),
    ];
    expect(deduplicateNodes(nodes)).toEqual(nodes);
  });

  it('normalizes omitted defaults and ignores header insertion order', () => {
    const earlier = node('earlier', {
      transport: { type: 'ws', headers: { Origin: 'https://example.com', Test: 'fixture' } },
    });
    const later = node('later', {
      encryption: 'none',
      tls: { enabled: false },
      transport: { type: 'ws', headers: { Test: 'fixture', Origin: 'https://example.com' } },
      createdAt: 2,
    });
    expect(deduplicateNodes([earlier, later])).toEqual([later]);
  });

  it('matches disabled options to omitted ones but keeps genuinely obfuscated nodes distinct', () => {
    const plain: ProxyNode = { ...node('plain'), protocol: 'hysteria2', password: 'mock', tls: { enabled: true } };
    const legacy = { ...plain, obfs: ' NONE ', obfsPassword: 'unused', tls: { enabled: true, fingerprint: 'none' } };
    const obfuscated = { ...plain, id: 'obfuscated', obfs: 'salamander', obfsPassword: 'mock-obfs' };
    expect(deduplicateNodes([legacy, plain, obfuscated])).toEqual([plain, obfuscated]);
  });

  it('deduplicates equivalent WebSocket host fields and headers', () => {
    const share = node('share', { transport: { type: 'ws', host: 'front.example.com' } });
    const subscription = node('subscription', {
      updatedAt: 2,
      transport: { type: 'ws', headers: { Host: 'front.example.com' } },
    });
    expect(deduplicateNodes([share, subscription])).toEqual([subscription]);
  });
});

describe('filterNodes', () => {
  const city = node('city', { name: 'Alpha City', server: 'city.example.com' });
  const cloud = node('cloud', { name: 'Alpha Cloud', server: 'cloud.example.com' });
  const group = node('group', { name: 'Beta Cloud', groupId: 'subscription' });
  const socks: ProxyNode = { ...group, id: 'socks', name: 'Beta SOCKS', protocol: 'socks' };
  const nodes = [city, cloud, group, socks];

  it('combines case-insensitive search, group, and protocol filters', () => {
    expect(filterNodes(nodes, { query: ' CLOUD.EXAMPLE.COM:443 ', groupId: MANUAL_GROUP_ID, protocol: 'vless' })).toEqual([cloud]);
    expect(filterNodes(nodes, { groupId: 'subscription', protocol: 'socks' })).toEqual([socks]);
    expect(filterNodes(nodes, { query: 'no match' })).toEqual([]);
  });

  it('combines include and exclude regex and ignores invalid expressions', () => {
    expect(filterNodes(nodes, { includeRegex: '^Alpha', excludeRegex: /city/i })).toEqual([cloud]);
    expect(filterNodes(nodes, { includeRegex: '[', excludeRegex: '(' })).toEqual(nodes);
  });

  it('matches global expressions independently for each name', () => {
    const pattern = /^Alpha/g;
    expect(filterNodes(nodes, { includeRegex: pattern })).toEqual([city, cloud]);
    expect(pattern.lastIndex).toBe(0);
  });
});

describe('sortNodes and removeInvalidNodes', () => {
  const slow = node('slow', { metrics: { tcpingMs: 100, realDelayMs: 200, speedMbps: 8 } });
  const fast = node('fast', { metrics: { tcpingMs: 5, realDelayMs: 15, speedMbps: 60 }, createdAt: 2 });
  const failed = node('failed', { metrics: { tcpingMs: -1, realDelayMs: -1, speedMbps: -1 } });
  const untested = node('untested', { metrics: { realDelayMs: null, speedMbps: null } });
  const nodes = [failed, slow, untested, fast];

  it.each(['tcping', 'realDelay'] as const)('puts missing and failed %s results last in both directions', (key) => {
    expect(sortNodes(nodes, key)).toEqual([fast, slow, failed, untested]);
    expect(sortNodes(nodes, key, 'desc')).toEqual([slow, fast, failed, untested]);
  });

  it('sorts measured speed in both directions with failed and missing results last', () => {
    expect(sortNodes(nodes, 'speed')).toEqual([slow, fast, failed, untested]);
    expect(sortNodes(nodes, 'speed', 'desc')).toEqual([fast, slow, failed, untested]);
    expect(nodes).toEqual([failed, slow, untested, fast]);
  });

  it('sorts names, protocols, and creation times', () => {
    const http: ProxyNode = { ...failed, protocol: 'http' };
    expect(sortNodes([slow, fast], 'name')).toEqual([fast, slow]);
    expect(sortNodes([slow, http], 'protocol')).toEqual([http, slow]);
    expect(sortNodes(nodes, 'createdAt', 'desc')).toEqual([fast, failed, slow, untested]);
  });

  it('removes either failed latency test and keeps speed-only failures and untested nodes', () => {
    const badTcp = node('bad-tcp', { metrics: { tcpingMs: -1, realDelayMs: 30 } });
    const badDelay = node('bad-delay', { metrics: { tcpingMs: 1, realDelayMs: -1 } });
    const badSpeed = node('bad-speed', { metrics: { speedMbps: -1 } });
    expect(removeInvalidNodes([...nodes, badTcp, badDelay, badSpeed])).toEqual([slow, untested, fast, badSpeed]);
  });
});

describe('UDP-only node metrics', () => {
  const hysteria: ProxyNode = { ...node('hy2'), protocol: 'hysteria2', password: 'mock', metrics: { tcpingMs: -1 } };

  it('retains UDP-only nodes until real delay fails', () => {
    expect((['hysteria2', 'tuic', 'wireguard'] as const).every(isUdpOnlyProtocol)).toBe(true);
    expect(isUdpOnlyProtocol('vless')).toBe(false);
    expect(removeInvalidNodes([hysteria, { ...hysteria, metrics: { realDelayMs: -1 } }])).toEqual([hysteria]);
  });

  it('clears obsolete TCPing results when loading saved state', () => {
    const saved = { ...createInitialState(), nodes: [{ ...hysteria, metrics: { tcpingMs: -1, realDelayMs: 80 } }] };
    expect(normalizePersistedState(saved).nodes[0].metrics).toEqual({ tcpingMs: null, realDelayMs: 80 });
  });
});

describe('core defaults', () => {
  it.each(['none', ' NONE ', 'None', '', '  '])('cleans saved disabled modes "%s" on load without losing node data', (mode) => {
    const tls = { enabled: true, serverName: 'sni.example.com', alpn: ['h3'], insecure: true };
    const plain: ProxyNode = { ...node('plain'), protocol: 'hysteria2', password: 'none', tls, metrics: { realDelayMs: 50 } };
    const valid = { ...plain, id: 'valid', obfs: 'salamander', obfsPassword: ' CaseSensitive ' };
    const legacy = { ...plain, obfs: mode, obfsPassword: 'unused', tls: { ...tls, fingerprint: mode } };
    const ss: ProxyNode = { ...node('ss'), protocol: 'shadowsocks', method: 'none', password: '' };
    const saved = {
      ...createInitialState(), activeNodeId: plain.id,
      nodes: [legacy, valid, node('vless', { flow: mode, encryption: ' NONE ' }), { ...ss, plugin: mode, pluginOpts: 'unused' }],
    };
    const loaded = normalizePersistedState(saved);
    expect(loaded.activeNodeId).toBe(plain.id);
    expect(loaded.nodes).toEqual([plain, valid, node('vless', { encryption: 'none' }), ss]);
    expect(legacy).toMatchObject({ obfs: mode, obfsPassword: 'unused', tls: { fingerprint: mode } });
    expect(normalizePersistedState(loaded)).toEqual(loaded);
  });

  it('defaults ipv6Enabled to false and preserves explicit boolean values', () => {
    expect(createInitialState().settings.ipv6Enabled).toBe(false);
    const load = (ipv6Enabled: unknown) =>
      normalizePersistedState({ ...createInitialState(), settings: { ipv6Enabled } }).settings.ipv6Enabled;
    expect(load(undefined)).toBe(false);
    expect(load('true')).toBe(false);
    expect(load(true)).toBe(true);
    expect(load(false)).toBe(false);
  });

  it('normalizes damaged or duplicate per-app selections without dropping a valid mode', () => {
    const load = (perAppProxy: unknown) =>
      normalizePersistedState({ ...createInitialState(), settings: { perAppProxy } }).settings.perAppProxy;
    expect(load({ mode: 'include', packages: null })).toEqual({ mode: 'include', packages: [] });
    expect(load({ mode: 'unknown', packages: 'net.example.app' })).toEqual({ mode: 'all', packages: [] });
    expect(load({ mode: 'exclude', packages: [' net.example.app ', 42, '', 'net.example.app', 'net.example.B'] }))
      .toEqual({ mode: 'exclude', packages: ['net.example.app', 'net.example.B'] });
  });

  it('fills missing and blank update repos and keeps custom repos and HTTPS probe URLs', () => {
    const state = createInitialState();
    expect(state.settings.delayTestUrl).toBe('http://www.gstatic.com/generate_204');
    for (const updateRepo of [undefined, '', '   ']) {
      expect(normalizePersistedState({ ...state, settings: { updateRepo } }).settings.updateRepo).toBe(DEFAULT_UPDATE_REPO);
    }
    const settings = { updateRepo: 'owner/custom', delayTestUrl: 'https://example.com/204' };
    expect(normalizePersistedState({ ...state, settings }).settings).toMatchObject(settings);
  });

  it('creates fresh settings and initial state with a manual group and no credentials', () => {
    const state = createInitialState();
    expect(state).toMatchObject({
      nodes: [],
      groups: [{ id: MANUAL_GROUP_ID }],
      activeNodeId: null,
      rules: [],
      routingPresetVersion: 2,
      settings: {
        mixedPort: 10808,
        clashApiPort: 19090,
        allowLan: false,
        bypassChina: true,
        tunEnabled: false,
        tunMtu: 9000,
        androidTunMtu: 1400,
        hysteria2DefaultUpMbps: 100,
        hysteria2DefaultDownMbps: 100,
        delayTestTimeoutMs: 5000,
        delayTestConcurrency: 8,
        speedTestTimeoutMs: 15000,
        speedTestConcurrency: 1,
        speedTestUrl: 'https://speed.cloudflare.com/__down?bytes=52428800',
        blockWebRtcStun: true,
        blockQuic: true,
        ruleSetSource: 'sagernet',
        ruleSetUpdateInterval: '1d',
        language: 'zh-CN',
      },
    });
    expect(state.settings).toEqual(createDefaultSettings());
    expect(state.settings).not.toHaveProperty('webdavSync.password');
    expect(createDefaultRules()).not.toBe(state.rules);
    state.settings.perAppProxy.packages.push('example.fixture');
    expect(createInitialState().settings.perAppProxy.packages).toEqual([]);
  });

  it('normalizes new options from older state and filters malformed probe URLs', () => {
    const state = createInitialState();
    const load = (settings: unknown) => normalizePersistedState({ ...state, settings }).settings;
    for (const settings of [{}, { blockWebRtcStun: 0, blockQuic: 'false', ruleSetSource: 'unknown', ruleSetUpdateInterval: '0d' }]) {
      expect(load(settings)).toMatchObject({
        blockWebRtcStun: true, blockQuic: true, ruleSetSource: 'sagernet', ruleSetUpdateInterval: '1d',
      });
    }
    expect(load({
      blockWebRtcStun: false, blockQuic: false, ruleSetSource: 'jsdelivr', ruleSetUpdateInterval: '7d',
      customDelayTestUrls: [null, 123, ' ', ' https://example.com/test ', 'ftp://example.com/file'],
      customSpeedTestUrls: ['http://example.com/file', 'https://fixture:secret@example.com/file', 'broken'],
      webdavSync: { password: 'synthetic', lastSyncedAt: 105 },
    })).toMatchObject({
      blockWebRtcStun: false, blockQuic: false, ruleSetSource: 'jsdelivr', ruleSetUpdateInterval: '7d',
      customDelayTestUrls: ['https://example.com/test'], customSpeedTestUrls: ['http://example.com/file'],
      webdavSync: { password: 'synthetic', lastSyncedAt: 105 },
    });
    expect(load({ webdavSync: { password: 20, lastSyncedAt: Infinity } }).webdavSync).toEqual(state.settings.webdavSync);
  });

  it('normalizes saved bandwidth and Android TUN MTU and preserves valid values', () => {
    const state = createInitialState();
    const load = (settings: unknown) => normalizePersistedState({ ...state, settings }).settings;
    for (const invalid of [undefined, null, '1200', -1, 1500.5, NaN, Infinity]) {
      expect(load({ hysteria2DefaultUpMbps: invalid, hysteria2DefaultDownMbps: invalid, androidTunMtu: invalid }))
        .toMatchObject({ hysteria2DefaultUpMbps: 100, hysteria2DefaultDownMbps: 100, androidTunMtu: 1400 });
    }
    for (const invalid of [575, 65536]) expect(load({ androidTunMtu: invalid }).androidTunMtu).toBe(1400);
    for (const androidTunMtu of [576, 65535]) {
      const settings = { androidTunMtu, hysteria2DefaultUpMbps: 0, hysteria2DefaultDownMbps: 150, bypassChina: false };
      expect(load(settings)).toMatchObject(settings);
    }
  });

  it.each([undefined, 0, 1, 2, 3])('migrates only the old Android MTU default for preset version %s', (routingPresetVersion) => {
    const load = (androidTunMtu: number) =>
      normalizePersistedState({ ...createInitialState(), routingPresetVersion, settings: { androidTunMtu } });
    expect(load(1500).settings.androidTunMtu).toBe((routingPresetVersion ?? 0) < 2 ? 1400 : 1500);
    for (const mtu of [1280, 9000]) expect(load(mtu).settings.androidTunMtu).toBe(mtu);
  });

  it('upgrades v1 once without restoring removed scenarios or resetting a later MTU override', () => {
    const saved = { ...createInitialState(), routingPresetVersion: 1, scenarios: [], settings: { androidTunMtu: 1500 } };
    const migrated = normalizePersistedState(saved);
    expect(migrated).toMatchObject({ routingPresetVersion: 2, scenarios: [], settings: { androidTunMtu: 1400 } });
    migrated.settings.androidTunMtu = 1500;
    expect(normalizePersistedState(migrated)).toEqual(migrated);
  });

  it('migrates the old 10 MB preset and its default concurrency while preserving custom selections', () => {
    const state = createInitialState();
    const oldUrl = 'https://speed.cloudflare.com/__down?bytes=10485760';
    const newUrl = 'https://speed.cloudflare.com/__down?bytes=52428800';
    const customUrl = 'https://example.com/test';
    const load = (speedTestUrl: string, speedTestConcurrency: number) =>
      normalizePersistedState({ ...state, settings: { ...state.settings, speedTestUrl, speedTestConcurrency } }).settings;
    expect(load(oldUrl, 2)).toMatchObject({ speedTestUrl: newUrl, speedTestConcurrency: 1 });
    expect(load(oldUrl, 4)).toMatchObject({ speedTestUrl: newUrl, speedTestConcurrency: 4 });
    expect(load(customUrl, 2)).toMatchObject({ speedTestUrl: customUrl, speedTestConcurrency: 2 });
    expect(load(newUrl, 2)).toMatchObject({ speedTestUrl: newUrl, speedTestConcurrency: 2 });
  });

  it('formats bytes and speeds and handles missing measurements represented by non-finite or negative values', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.00 KB');
    expect(formatBytes(1536)).toBe('1.50 KB');
    expect(formatSpeed(2 * 1024 * 1024)).toBe('2.00 MB/s');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatSpeed(-1)).toBe('0 B/s');
  });
});
