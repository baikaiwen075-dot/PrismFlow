import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHINA_DIRECT_FALLBACK_DOMAINS, extractHotSwitchMeta, GOOGLE_PROXY_DOMAINS, proxyOutboundTag } from '../index.js';
import { createDefaultScenarioRules, createDefaultSettings, createInitialState, normalizePersistedState } from '../defaults.js';
import {
  buildOutboundFromNode, buildProbeBatchConfig, buildProbePoolConfig, buildSingBoxConfig, SingBoxAdapter,
} from '../singbox/compiler.js';
import { buildProbeDirectDnsServer } from '../singbox/dns.js';
import { isUsableSecondaryNode } from '../singbox/outbound.js';
import type { AppSettings, ProxyNode, RoutingRule, ScenarioRule, SingBoxConfigOptions } from '../types.js';

const base = {
  id: 'test-node', name: 'Test node', server: 'example.com', port: 443,
  groupId: 'manual', createdAt: 1, updatedAt: 1,
};
const uuid = '00000000-0000-4000-8000-000000000001';
const proxy: Extract<ProxyNode, { protocol: 'vless' }> = { ...base, protocol: 'vless', uuid };
const hysteria2: ProxyNode = { ...base, protocol: 'hysteria2', password: 'mock-hy2' };
const plainHysteria2 = {
  ...hysteria2, obfs: 'none',
  tls: { enabled: true, serverName: 'sni.example.com', insecure: true, alpn: ['h3'] },
};
const tuic: ProxyNode = { ...base, protocol: 'tuic', uuid, password: 'mock-tuic' };
const wireguard: Extract<ProxyNode, { protocol: 'wireguard' }> = {
  ...base, protocol: 'wireguard', server: '192.0.2.7', port: 51820,
  privateKey: 'test-private', peerPublicKey: 'test-public', preSharedKey: 'test-preshared',
  localAddress: ['10.0.0.2/32', '2001:db8::2/128'], mtu: 1420, reserved: [0, 1, 2],
};

function configOptions(
  settings: Partial<AppSettings> = {}, options: Partial<SingBoxConfigOptions> = {},
): SingBoxConfigOptions {
  return {
    node: proxy, settings: { ...createDefaultSettings(), bypassChina: false, ...settings },
    rules: [], clashApiSecret: 'test-api-secret', ...options,
  };
}

function rule(id: string, input: Partial<RoutingRule> = {}): RoutingRule {
  return {
    id, name: id, enabled: true, priority: 10, matchType: 'domain', values: [`${id}.example`],
    action: 'direct', ...input,
  };
}

function scenario(id: string, input: Partial<ScenarioRule> = {}): ScenarioRule {
  return {
    id, name: id, enabled: true, presetKey: 'custom', priority: 10,
    ruleSetUrls: [], extraDomainSuffixes: [`${id}.example`], target: { type: 'proxy' }, ...input,
  };
}

function multiNodeOptions(): SingBoxConfigOptions {
  const secondary: ProxyNode = { ...proxy, id: 'secondary', server: 'secondary.example.com' };
  const media: ProxyNode = { ...proxy, id: 'media', server: 'media.example.com' };
  const scenarios = createDefaultScenarioRules()
    .filter(({ presetKey }) => ['ai', 'google', 'youtube', 'github'].includes(presetKey))
    .map((preset): ScenarioRule => ({
      ...preset, enabled: true,
      target: { type: 'node', nodeId: preset.presetKey === 'youtube' ? media.id : secondary.id },
    }));
  return configOptions({
    blockWebRtcStun: true, bypassLan: true, bypassChina: true, blockAds: true,
    ruleSetSource: 'metacubex', ruleSetUpdateInterval: '3d',
  }, {
    schema: 'modern', platform: 'windows', nodes: [proxy, secondary, media], scenarios,
  });
}

const fallbackRoute = { domain_suffix: CHINA_DIRECT_FALLBACK_DOMAINS, action: 'route', outbound: 'direct' };
const fallbackDns = { domain_suffix: CHINA_DIRECT_FALLBACK_DOMAINS, action: 'route', server: 'dns-direct' };
const googleRoute = { domain_suffix: GOOGLE_PROXY_DOMAINS, action: 'route', outbound: 'proxy' };
const googleDns = { domain_suffix: GOOGLE_PROXY_DOMAINS, action: 'route', server: 'dns-remote' };
const legacyQuic = { protocol: 'quic', action: 'route', outbound: 'block' };
const modernQuic = { protocol: 'quic', action: 'reject' };

it('keeps domestic video, OEM and cloud fallback domains unique and excludes overseas services', () => {
  expect(new Set(CHINA_DIRECT_FALLBACK_DOMAINS).size).toBe(CHINA_DIRECT_FALLBACK_DOMAINS.length);
  expect(CHINA_DIRECT_FALLBACK_DOMAINS).toEqual(expect.arrayContaining([
    'volces.com', 'volccdn.com', 'volcengine.com', 'ibytedtos.com', 'bytetos.com', 'bytednsdoc.com',
    'byteacctimg.com', 'byteeffecttos.com', 'toutiaovod.com', 'toutiaostatic.com', 'toutiaopage.com',
    'zjcdn.com', 'bdurl.net', 'jinritemai.com', 'ecombdapi.com', 'ecombdimg.com', 'douyinfe.com',
    'coloros.com', 'heytapimage.com', 'heytapdl.com', 'oppomobile.com', 'allawnos.com',
    'vivo.com', 'iqoo.com', 'vmall.com', 'dbankcdn.com', 'hihonor.com',
    'kuaishou.com', 'yximgs.com', 'kwimgs.com', 'myqcloud.com', 'qcloud.com', 'gtimg.com',
  ]));
  for (const domain of ['tiktok.com', 'tiktokv.com', 'tiktokcdn.com', 'byteoversea.com', 'coze.com']) {
    expect(CHINA_DIRECT_FALLBACK_DOMAINS).not.toContain(domain);
  }
});

describe.each(['1.11', 'modern'] as const)('built-in China routing (%s)', (schema) => {
  const quic = schema === 'modern' ? modernQuic : legacyQuic;

  it('keeps custom, LAN, ad and scenario routes first, with no China rule-set required', () => {
    const config = buildSingBoxConfig(configOptions({
      bypassChina: true, chinaRuleSetUrls: [], blockAds: true, fakeIpEnabled: true,
    }, {
      schema, platform: schema === '1.11' ? 'android' : 'windows',
      rules: [rule('custom', { values: ['custom.example.cn'], action: 'proxy' })],
      scenarios: [scenario('ai', { presetKey: 'ai', extraDomainSuffixes: ['ai.example.cn'] })],
    }));
    const route = config.route as { rules: object[]; rule_set: Array<{ tag: string }> };
    expect(CHINA_DIRECT_FALLBACK_DOMAINS).toEqual(expect.arrayContaining([
      '.cn', 'douyin.com', 'douyinvod.com', 'weixin.qq.com', 'alipay.com', 'miui.com', 'huawei.com', 'bilibili.com',
    ]));
    expect(route.rules.slice(-11)).toEqual([
      { domain: ['custom.example.cn'], ...quic },
      { domain: ['custom.example.cn'], action: 'route', outbound: 'proxy' },
      expect.objectContaining({ domain: ['localhost'], outbound: 'direct' }),
      { ip_is_private: true, action: 'route', outbound: 'direct' },
      { rule_set: [route.rule_set[0].tag], ...(schema === 'modern' ? { action: 'reject' } : { action: 'route', outbound: 'block' }) },
      { domain_suffix: ['ai.example.cn'], ...quic },
      { domain_suffix: ['ai.example.cn'], action: 'route', outbound: 'proxy' },
      { domain_suffix: GOOGLE_PROXY_DOMAINS, ...quic },
      googleRoute,
      fallbackRoute,
      quic,
    ]);
    const dns = config.dns as { rules: object[] };
    expect(dns.rules.slice(-5)).toEqual([
      { domain: ['custom.example.cn'], action: 'route', server: 'dns-remote' },
      { domain_suffix: ['ai.example.cn'], action: 'route', server: 'dns-remote' },
      googleDns,
      fallbackDns,
      { query_type: ['A'], action: 'route', server: 'dns-fakeip' },
    ]);
  });

  it.each([
    ['rule', false], ['global', true], ['direct', true],
  ] as const)('omits both fallback rules in %s mode with bypassChina=%s', (routingMode, bypassChina) => {
    const config = buildSingBoxConfig(configOptions({ routingMode, bypassChina }, { schema }));
    expect(config.route).not.toHaveProperty('rules', expect.arrayContaining([fallbackRoute]));
    expect(config.dns).not.toHaveProperty('rules', expect.arrayContaining([fallbackDns]));
    expect(config.route).not.toHaveProperty('rules', expect.arrayContaining([googleRoute]));
    expect(config.dns).not.toHaveProperty('rules', expect.arrayContaining([googleDns]));
  });
});

describe('split DNS', () => {
  it('uses mirrored scenario tags and domains before China direct DNS and keeps the remote DoH default', () => {
    const options = multiNodeOptions();
    const config = buildSingBoxConfig(options);
    const route = config.route as { rule_set: Array<{ tag: string; url: string }> };
    const geosite = route.rule_set.find(({ url }) => url.endsWith('/geo/geosite/cn.srs'))!;
    const geoip = route.rule_set.find(({ url }) => url.endsWith('/geo/geoip/cn.srs'))!;
    const remoteSet = (...names: string[]) => ({
      rule_set: names.map((name) => route.rule_set.find(({ url }) => url.endsWith(`/geo/geosite/${name}.srs`))!.tag),
      action: 'route', server: 'dns-remote',
    });
    expect(config.dns).toMatchObject({
      independent_cache: true,
      strategy: 'ipv4_only',
      final: 'dns-remote',
      servers: expect.arrayContaining([expect.objectContaining({
        tag: 'dns-remote', type: 'https', detour: 'proxy',
      })]),
      rules: [
        { domain: ['localhost'], domain_suffix: ['.localhost', '.local', '.lan', '.home.arpa'], action: 'route', server: 'dns-local' },
        { query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
        remoteSet('openai', 'anthropic', 'google-gemini'),
        {
          domain_suffix: options.scenarios!.find(({ presetKey }) => presetKey === 'ai')!.extraDomainSuffixes,
          action: 'route', server: 'dns-remote',
        },
        remoteSet('youtube'),
        remoteSet('github'),
        {
          domain_suffix: options.scenarios!.find(({ presetKey }) => presetKey === 'github')!.extraDomainSuffixes,
          action: 'route', server: 'dns-remote',
        },
        remoteSet('google'),
        googleDns,
        fallbackDns,
        { rule_set: [geosite.tag], action: 'route', server: 'dns-direct' },
      ],
    });
    expect(config.route).toHaveProperty('rules', expect.arrayContaining([
      { rule_set: [geosite.tag], action: 'route', outbound: 'direct' },
      { rule_set: [geoip.tag], action: 'route', outbound: 'direct' },
    ]));
    expect(config.outbounds).toHaveLength(4);
  });

  it('uses the registered tag after mirroring and leaves GeoIP in traffic routing', () => {
    const config = buildSingBoxConfig(configOptions({
      bypassChina: true, fakeIpEnabled: true, bypassLan: false,
      chinaRuleSetUrls: ['https://example.com/geoip-cn.srs', 'https://example.com/geosite-cn.srs'],
      ruleSetMirrorPrefix: 'https://example.net/mirror/',
    }, { schema: 'modern' }));
    const { rule_set: [{ tag: geosite }, { tag: geoip }] } = config.route as { rule_set: { tag: string }[] };
    expect(config.route).toHaveProperty('rules', [
      { action: 'sniff' },
      { port: 53, action: 'hijack-dns' },
      { protocol: 'stun', action: 'reject' },
      { network: 'udp', port: [3478, 5349, 19302], action: 'reject' },
      { domain_suffix: GOOGLE_PROXY_DOMAINS, ...modernQuic },
      googleRoute,
      fallbackRoute,
      { rule_set: [geosite], action: 'route', outbound: 'direct' },
      { rule_set: [geoip], action: 'route', outbound: 'direct' },
      modernQuic,
    ]);
    expect(config.dns).toHaveProperty('rules', [
      { query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
      googleDns,
      fallbackDns,
      { rule_set: [geosite], action: 'route', server: 'dns-direct' },
      { query_type: ['A'], action: 'route', server: 'dns-fakeip' },
    ]);
  });
});

describe('remote rule-set sources', () => {
  it.each([
    ['sagernet', undefined, 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs',
      'https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs'],
    ['metacubex', '3d', 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/cn.srs',
      'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geoip/cn.srs'],
    ['jsdelivr', '7d', 'https://cdn.jsdelivr.net/gh/SagerNet/sing-geosite@rule-set/geosite-cn.srs',
      'https://cdn.jsdelivr.net/gh/SagerNet/sing-geoip@rule-set/geoip-cn.srs'],
  ] as const)('uses %s before applying a mirror and sets the interval for every remote rule-set', (source, interval, geosite, geoip) => {
    const mirror = 'https://example.net/mirror/';
    const custom = 'https://example.com/custom-ads.srs';
    const config = buildSingBoxConfig(configOptions({
      bypassChina: true, blockAds: true, adRuleSetUrls: [custom], ruleSetMirrorPrefix: mirror,
      ruleSetSource: source, ruleSetUpdateInterval: interval,
    }));
    const { rule_set: ruleSets } = config.route as { rule_set: Array<{ url: string; update_interval: string }> };
    expect(ruleSets.map(({ url, update_interval }) => [url, update_interval])).toEqual(
      [custom, geosite, geoip].map((url) => [mirror + url, interval ?? '1d']),
    );
  });
});

function allProtocolOptions(): SingBoxConfigOptions & { nodes: ProxyNode[] } {
  const fixtures: ProxyNode[] = [
    { ...proxy, flow: 'xtls-rprx-vision', tls: { enabled: true, serverName: 'example.com' } },
    { ...base, protocol: 'vmess', uuid },
    { ...base, protocol: 'trojan', password: 'mock-trojan', transport: { type: 'grpc', serviceName: 'fixture' } },
    { ...base, protocol: 'shadowsocks', method: 'aes-256-gcm', password: 'mock-ss' },
    hysteria2,
    tuic,
    {
      ...wireguard, privateKey: Buffer.alloc(32, 1).toString('base64'),
      peerPublicKey: Buffer.alloc(32, 2).toString('base64'), preSharedKey: undefined,
    },
    { ...base, protocol: 'socks', port: 1080 },
    { ...base, protocol: 'http', port: 8080 },
  ];
  const nodes = fixtures.map((node) => ({ ...node, id: node.protocol }));
  return {
    ...configOptions({ bypassChina: true }, {
      schema: 'modern', platform: 'windows', node: nodes[0],
      scenarios: nodes.slice(1).map((node) => scenario(node.id, {
        target: { type: 'node', nodeId: node.id },
      })),
    }),
    nodes,
  };
}

function windowsHysteriaConfig(tunEnabled: boolean) {
  return buildSingBoxConfig(configOptions({ systemProxyMode: 'set', tunEnabled }, {
    platform: 'windows', node: hysteria2, schema: 'modern',
  }));
}

const poolOptions = {
  workerPorts: [25000, 25001], clashApiPort: 25002, clashApiSecret: 'mock-pool-secret',
};

describe('buildProbeDirectDnsServer', () => {
  it.each([
    undefined, ' ', 'local', 'not a URL', 'udp://223.5.5.5', 'tcp://223.5.5.5', 'https://223.5.5.5:53',
    'tls://256.0.0.1', 'quic://1.2.3.x', 'h3://[invalid]', 'https://127.1', 'https://0177.0.0.1',
    'https://0x7f.0.0.1', 'https://%31%32%37.0.0.1',
  ])('rejects unsafe or non-canonical literals in %s for both schemas', (address) => {
    expect(buildProbeDirectDnsServer(address, true)).toBeUndefined();
    expect(buildProbeDirectDnsServer(address, false)).toBeUndefined();
  });

  it.each(['https', 'h3', 'tls', 'quic'])('supports bracketed IPv6 and a custom legacy detour for %s', (type) => {
    const address = `${type}://[2001:db8::1]:8443`;
    expect(buildProbeDirectDnsServer(address, true)).toEqual({
      type, tag: 'dns-direct', server: '2001:db8::1', server_port: 8443,
    });
    expect(buildProbeDirectDnsServer(address, false, 'alternate')).toEqual({
      address, tag: 'dns-direct', detour: 'alternate',
    });
  });
});

describe.each(['pool', 'batch'] as const)('probe %s interface binding', (kind) => {
  const nodes = [{ ...hysteria2, id: 'hy2' }, { ...tuic, id: 'tuic' }];
  const doh = 'https://223.5.5.5/dns-query';
  describe.each(['1.11', 'modern'] as const)('%s', (schema) => {
    function build(defaultInterface?: string, dnsDirect?: string, ipv6Enabled?: boolean) {
      const options = { nodes, schema, defaultInterface, dnsDirect, ipv6Enabled };
      return kind === 'pool'
        ? buildProbePoolConfig({ ...options, ...poolOptions }).config
        : buildProbeBatchConfig({ ...options, startPort: 25000 }).config;
    }

    it('ignores DNS overrides without an interface and preserves the original resolver', () => {
      const baseline = build();
      expect(build(undefined, doh, false)).toStrictEqual(baseline);
      expect(build('  ', doh, false)).toStrictEqual(baseline);
      expect(baseline.route).not.toHaveProperty('default_interface');
      if (schema === 'modern') {
        expect(baseline.dns).toEqual({ strategy: 'prefer_ipv4', servers: [{ type: 'local', tag: 'dns-local' }] });
        expect(baseline.route).toHaveProperty('default_domain_resolver', 'dns-local');
      } else {
        expect(baseline).not.toHaveProperty('dns');
        expect(baseline.route).not.toHaveProperty('default_domain_resolver');
      }
    });

    it.each(['local', '223.5.5.5', 'https://dns.example.com/dns-query'])(
      'binds the interface but keeps the original DNS behavior for %s', (address) => {
        const baseline = build();
        expect(build(' Ethernet 2 ', address, false)).toStrictEqual({
          ...baseline, route: { ...(baseline.route as object), default_interface: 'Ethernet 2' },
        });
      },
    );

    it.each([false, true])('binds DoH and both QUIC nodes with ipv6Enabled=%s', (ipv6Enabled) => {
      const config = build(' Ethernet 2 ', ` ${doh} `, ipv6Enabled);
      const strategy = ipv6Enabled ? 'prefer_ipv4' : 'ipv4_only';
      expect(config.route).toHaveProperty('default_interface', 'Ethernet 2');
      expect(config.route).not.toHaveProperty('auto_detect_interface');
      expect(config.inbounds).toHaveLength(2);
      expect(config.outbounds).toContainEqual(expect.objectContaining({ type: 'hysteria2', tag: 'probe-node-1' }));
      expect(config.outbounds).toContainEqual(expect.objectContaining({ type: 'tuic', tag: 'probe-node-2' }));
      const direct = { type: 'direct', tag: 'probe-direct' };
      if (schema === 'modern') {
        expect(config.dns).toEqual({
          strategy, servers: [{ type: 'https', tag: 'dns-direct', server: '223.5.5.5', path: '/dns-query' }],
        });
        expect(config.route).toHaveProperty('default_domain_resolver', { server: 'dns-direct', strategy });
        expect(config.outbounds).not.toContainEqual(direct);
      } else {
        expect(config.dns).toEqual({
          strategy, servers: [{ address: doh, tag: 'dns-direct', detour: 'probe-direct' }], final: 'dns-direct',
        });
        expect(config.route).not.toHaveProperty('default_domain_resolver');
        expect(config.route).toHaveProperty('final', 'probe-block');
        expect(config.outbounds).toContainEqual(direct);
      }
    });
  });
});

describe.each(['1.11', 'modern'] as const)('buildProbePoolConfig (%s)', (schema) => {
  const invalid: ProxyNode = { ...proxy, id: 'invalid', encryption: 'unsupported' };

  it('routes each mixed inbound to its own selector sharing all usable outbound tags', () => {
    const { nodes } = allProtocolOptions();
    const pool = buildProbePoolConfig({ ...poolOptions, schema, nodes, hysteria2DefaultUpMbps: 50 });
    expect(pool.skipped).toBeUndefined();
    expect(pool).toMatchObject({ ...poolOptions, selectorTags: ['probe-sel-0', 'probe-sel-1'] });
    expect(pool.nodeTags).toEqual(nodes.map(({ id }, index) => ({ nodeId: id, tag: `probe-node-${index + 1}` })));
    const { config } = pool;
    expect(config.log).toEqual({ level: 'warn', timestamp: true });
    expect(config.experimental).toEqual({ clash_api: {
      external_controller: '127.0.0.1:25002', secret: poolOptions.clashApiSecret,
    } });
    expect(config.inbounds).toEqual(pool.workerPorts.map((port, w) => ({
      type: 'mixed', listen: '127.0.0.1', listen_port: port, tag: `probe-in-${w}`,
    })));
    const tags = pool.nodeTags.map(({ tag }) => tag);
    expect(config.outbounds).toContainEqual(expect.objectContaining({ type: 'hysteria2', up_mbps: 50 }));
    expect(config.outbounds).toEqual(expect.arrayContaining(pool.selectorTags.map((tag) => ({
      type: 'selector', tag, outbounds: tags, default: 'probe-node-1',
    }))));
    const rules = pool.selectorTags.map((outbound, w) => ({ inbound: `probe-in-${w}`, action: 'route', outbound }));
    if (schema === 'modern') {
      expect(config.endpoints).toMatchObject([{ type: 'wireguard', tag: 'probe-node-7' }]);
      expect(config.outbounds).toHaveLength(10);
      expect(config.dns).toEqual({ strategy: 'prefer_ipv4', servers: [{ type: 'local', tag: 'dns-local' }] });
      expect(config.route).toEqual({ default_domain_resolver: 'dns-local', rules: [
        ...rules, { inbound: ['probe-in-0', 'probe-in-1'], invert: true, action: 'reject' },
      ] });
    } else {
      expect(config.endpoints).toBeUndefined();
      expect(config.outbounds).toHaveLength(12);
      expect(config.outbounds).toContainEqual(expect.objectContaining({ type: 'wireguard', tag: 'probe-node-7' }));
      expect(config.outbounds).toContainEqual({ type: 'block', tag: 'probe-block' });
      expect(config.route).toEqual({ final: 'probe-block', rules });
      expect(config.dns).toBeUndefined();
    }
  });

  it('keeps original tag numbers, trims surplus workers and uses a WireGuard endpoint for keepalive', () => {
    const wg = allProtocolOptions().nodes.find((node) => node.protocol === 'wireguard')!;
    const pool = buildProbePoolConfig({
      ...poolOptions, schema, logLevel: 'error',
      nodes: [invalid, { ...wg, persistentKeepaliveInterval: 20 }, { ...proxy, port: 0 }],
    });
    expect(pool.skipped).toEqual([
      { nodeId: invalid.id, error: expect.stringMatching(/VLESS/) },
      { nodeId: proxy.id, error: expect.any(String) },
    ]);
    expect(pool.workerPorts).toEqual([25000]);
    expect(pool.selectorTags).toEqual(['probe-sel-0']);
    expect(pool.nodeTags).toEqual([{ nodeId: wg.id, tag: 'probe-node-2' }]);
    expect(pool.config).toMatchObject({
      log: { level: 'error' },
      endpoints: [{ tag: 'probe-node-2', peers: [{ persistent_keepalive_interval: 20 }] }],
    });
    expect(pool.config.outbounds).toContainEqual({
      type: 'selector', tag: 'probe-sel-0', outbounds: ['probe-node-2'], default: 'probe-node-2',
    });
  });

  it('emits no empty selectors or dangling routes when every node fails', () => {
    const pool = buildProbePoolConfig({ ...poolOptions, schema, nodes: [invalid] });
    expect(pool).toMatchObject({ nodeTags: [], workerPorts: [], selectorTags: [], skipped: [{ nodeId: invalid.id }] });
    expect(pool.config.inbounds).toEqual([]);
    expect(pool.config.outbounds).toEqual(schema === 'modern' ? [] : [{ type: 'block', tag: 'probe-block' }]);
    expect(pool.config.route).toMatchObject({ rules: [] });
  });
});

it.each([0, -1, 1.5, 65536, NaN])('rejects invalid port %s even if a worker would be unused', (port) => {
  const options = { ...poolOptions, nodes: [proxy] };
  expect(() => buildProbePoolConfig({ ...options, clashApiPort: port })).toThrow(RangeError);
  expect(() => buildProbePoolConfig({ ...options, workerPorts: [1, port] })).toThrow(RangeError);
});

it('accepts both port boundaries and requires a non-blank pool secret', () => {
  const options = { ...poolOptions, nodes: [proxy], workerPorts: [1], clashApiPort: 65535 };
  expect(buildProbePoolConfig(options).workerPorts).toEqual([1]);
  expect(() => buildProbePoolConfig({ ...options, clashApiSecret: ' ' })).toThrow(/secret/);
});

const configuredSingBox = process.env.PRISMFLOW_SING_BOX_PATH;
const singBox = configuredSingBox ?? (process.env.APPDATA && join(process.env.APPDATA, 'PrismFlow', 'bin', 'sing-box.exe'));

function readSingBoxVersion(binary: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'prismflow-version-'));
  try {
    return spawnSync(binary, ['version'], {
      cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 5000,
    }).stdout ?? '';
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const hasSingBox114 = singBox && existsSync(singBox) && /^sing-box version 1\.14\.\d+\r?$/m.test(readSingBoxVersion(singBox));

it.skipIf(!configuredSingBox && !hasSingBox114).each([
  ['Windows Hysteria2 and DoH without TUN', () => windowsHysteriaConfig(false)],
  ['Windows Hysteria2 and DoH with TUN', () => windowsHysteriaConfig(true)],
  ['Hysteria2 with obfs=none and h3', () => buildSingBoxConfig(configOptions({}, {
    node: plainHysteria2, schema: 'modern', platform: 'windows',
  }))],
  ['multi-node routing', () => buildSingBoxConfig(multiNodeOptions())],
  ['all nine live protocols', () => buildSingBoxConfig(allProtocolOptions())],
  ['hot selector with all nine protocols', () => buildSingBoxConfig({ ...allProtocolOptions(), hotSwitch: true })],
  ...(['rule', 'global', 'direct'] as const).map((routingMode) => [
    `hot multi-node scenarios in ${routingMode} mode`, () => {
      const options = multiNodeOptions();
      return buildSingBoxConfig({ ...options, hotSwitch: true, settings: { ...options.settings, routingMode } });
    },
  ] as const),
  ['hot multi-node scenarios with FakeIP', () => {
    const options = multiNodeOptions();
    return buildSingBoxConfig({ ...options, hotSwitch: true, settings: { ...options.settings, fakeIpEnabled: true } });
  }],
  ['selector pool with all nine protocols', () => {
    const { nodes, schema } = allProtocolOptions();
    const pool = buildProbePoolConfig({ ...poolOptions, nodes, schema });
    expect(pool.skipped).toBeUndefined();
    expect(pool.nodeTags).toHaveLength(9);
    return pool.config;
  }],
  ['all nine probe protocols', () => {
    const { nodes, schema, settings } = allProtocolOptions();
    const { hysteria2DefaultUpMbps, hysteria2DefaultDownMbps } = settings;
    return buildProbeBatchConfig({
      nodes, startPort: 25000, schema, hysteria2DefaultUpMbps, hysteria2DefaultDownMbps,
    }).config;
  }],
] as const)('validates %s with real sing-box 1.14.x check -c', (_, buildConfig) => {
  expect(hasSingBox114, 'PRISMFLOW_SING_BOX_PATH must point to sing-box 1.14.x').toBe(true);
  const directory = mkdtempSync(join(tmpdir(), 'prismflow-config-check-'));
  try {
    const configPath = join(directory, 'config.json');
    writeFileSync(configPath, JSON.stringify(buildConfig()));
    const check = spawnSync(singBox!, ['check', '-c', configPath], {
      cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 5000,
    });
    expect(check.status, check.error?.message ?? check.stderr).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 10_000);

describe.each(['1.11', 'modern'] as const)('raw node options (%s)', (schema) => {
  it.each([
    ['none', undefined, undefined],
    [' NoNE ', 'stale', undefined],
    ['  ', 'stale', undefined],
    ['Salamander', 'mock-obfs', { type: 'salamander', password: 'mock-obfs' }],
  ] as const)('normalizes Hysteria2 obfs "%s" for secondary, probe and live use', (obfs, obfsPassword, expected) => {
    const node = { ...plainHysteria2, obfs, obfsPassword };
    expect(isUsableSecondaryNode(node, schema)).toBe(true);
    const outbound = buildOutboundFromNode(node, 'proxy', undefined, schema);
    expect(outbound.tls).toEqual({ enabled: true, server_name: 'sni.example.com', insecure: true, alpn: ['h3'] });
    if (expected) expect(outbound.obfs).toEqual(expected);
    else expect(outbound).not.toHaveProperty('obfs');

    const probe = buildProbeBatchConfig({ nodes: [node], startPort: 25000, schema });
    expect(probe.skipped).toBeUndefined();
    expect(probe.portMap).toEqual([{ nodeId: node.id, port: 25000, tag: 'probe-node-1' }]);
    expect(probe.config).toHaveProperty('outbounds.0', { ...outbound, tag: 'probe-node-1' });
    const live = buildSingBoxConfig(configOptions({
      hysteria2DefaultUpMbps: 0, hysteria2DefaultDownMbps: 0,
    }, { node, schema }));
    expect(live).toHaveProperty('outbounds.0', outbound);
  });

  it.each([
    { ...hysteria2, obfs: 'unsupported', obfsPassword: 'mock-obfs' },
    { ...proxy, flow: 'unsupported' },
  ])('rejects unsupported $protocol options and skips the probe', (node) => {
    expect(isUsableSecondaryNode(node, schema)).toBe(false);
    expect(() => buildOutboundFromNode(node, 'proxy', undefined, schema)).toThrow(/obfs|flow/i);
    expect(() => buildSingBoxConfig(configOptions({}, { node, schema }))).toThrow(/obfs|flow/i);
    const probe = buildProbeBatchConfig({ nodes: [node], startPort: 25000, schema });
    expect(probe.portMap).toEqual([]);
    expect(probe.skipped).toMatchObject([{ nodeId: node.id }]);
  });

  it('omits disabled VLESS, TLS and plugin options while keeping the Shadowsocks none cipher', () => {
    const vless = { ...proxy, flow: ' None ', encryption: 'NONE', tls: { enabled: true, fingerprint: ' NONE ' } };
    expect(isUsableSecondaryNode(vless, schema)).toBe(true);
    const outbound = buildOutboundFromNode(vless, 'proxy', undefined, schema);
    expect(outbound).not.toHaveProperty('flow');
    expect(outbound.tls).toEqual({ enabled: true });
    const reality = { ...vless, tls: { ...vless.tls, reality: { publicKey: 'test-key' } } };
    expect(buildOutboundFromNode(reality, 'proxy', undefined, schema).tls).toMatchObject({
      utls: { enabled: true, fingerprint: 'chrome' },
    });

    const ss: ProxyNode = { ...base, protocol: 'shadowsocks', method: 'none', password: '', plugin: ' NONE ', pluginOpts: 'stale' };
    expect(isUsableSecondaryNode(ss, schema)).toBe(true);
    const shadowsocks = buildOutboundFromNode(ss, 'proxy', undefined, schema);
    expect(shadowsocks.method).toBe('none');
    expect(shadowsocks).not.toHaveProperty('plugin');
    expect(shadowsocks).not.toHaveProperty('plugin_opts');
  });
});

describe('buildOutboundFromNode', () => {
  const cases: Array<[ProxyNode, Record<string, unknown>]> = [
    [{
      ...proxy, flow: 'xtls-rprx-vision', encryption: 'none', transport: { type: 'tcp' },
      tls: { enabled: true, serverName: 'sni.example.com', reality: { publicKey: 'test-key', shortId: 'abcd' } },
    }, {
      uuid, flow: 'xtls-rprx-vision', packet_encoding: 'xudp',
      tls: {
        enabled: true, server_name: 'sni.example.com',
        utls: { enabled: true, fingerprint: 'chrome' },
        reality: { enabled: true, public_key: 'test-key', short_id: 'abcd' },
      },
    }],
    [{
      ...base, protocol: 'vmess', uuid, alterId: 0, security: 'aes-128-gcm',
      tls: { enabled: true, insecure: false, alpn: ['http/1.1'], fingerprint: 'firefox' },
      transport: { type: 'ws', path: '/ws', host: 'edge.example.com', headers: { 'X-Test': 'value' } },
    }, {
      uuid, alter_id: 0, security: 'aes-128-gcm', packet_encoding: 'xudp',
      tls: { enabled: true, insecure: false, alpn: ['http/1.1'], utls: { enabled: true, fingerprint: 'firefox' } },
      transport: { type: 'ws', path: '/ws', headers: { Host: 'edge.example.com', 'X-Test': 'value' } },
    }],
    [{
      ...base, protocol: 'trojan', password: 'mock-trojan',
      transport: { type: 'grpc', serviceName: 'test-service' },
    }, {
      password: 'mock-trojan', tls: { enabled: true },
      transport: { type: 'grpc', service_name: 'test-service', idle_timeout: '15s', ping_timeout: '15s' },
    }],
    [{
      ...base, protocol: 'shadowsocks', method: 'aes-256-gcm', password: 'mock-ss',
      plugin: 'obfs', pluginOpts: 'obfs=http;obfs-host=example.com',
    }, {
      method: 'aes-256-gcm', password: 'mock-ss', plugin: 'obfs-local', plugin_opts: 'obfs=http;obfs-host=example.com',
    }],
    [{
      ...base, protocol: 'hysteria2', password: 'mock-hy2', obfs: 'salamander',
      obfsPassword: 'mock-obfs', upMbps: 25.5, downMbps: 100,
    }, {
      password: 'mock-hy2', obfs: { type: 'salamander', password: 'mock-obfs' },
      up_mbps: 25, down_mbps: 100, tls: { enabled: true },
    }],
    [{
      ...base, protocol: 'tuic', uuid, password: 'mock-tuic', congestionControl: 'bbr',
      udpRelayMode: 'quic', zeroRttHandshake: false, tls: { enabled: true, disableSni: true, alpn: ['h3'] },
    }, {
      uuid, password: 'mock-tuic', congestion_control: 'bbr', udp_relay_mode: 'quic',
      zero_rtt_handshake: false, tls: { enabled: true, disable_sni: true, alpn: ['h3'] },
    }],
    [wireguard, {
      private_key: 'test-private', peer_public_key: 'test-public', pre_shared_key: 'test-preshared',
      local_address: ['10.0.0.2/32', '2001:db8::2/128'], mtu: 1420, reserved: [0, 1, 2],
    }],
    [{
      ...base, protocol: 'socks', username: 'mock-user', password: 'mock-pass', version: '4a',
    }, { username: 'mock-user', password: 'mock-pass', version: '4a' }],
    [{
      ...base, protocol: 'http', username: 'mock-user', password: 'mock-pass',
      tls: { enabled: true, serverName: 'example.com' },
    }, { username: 'mock-user', password: 'mock-pass', tls: { enabled: true, server_name: 'example.com' } }],
  ];
  for (const [node, fields] of cases) {
    it(`compiles ${node.protocol}`, () => {
      expect(buildOutboundFromNode(node, 'example')).toEqual({
        type: node.protocol, tag: 'example', server: node.server, server_port: node.port, ...fields,
      });
    });
  }

  it('enables XUDP for plain VLESS and defaults TUIC to BBR and native UDP relay', () => {
    expect(buildOutboundFromNode(proxy)).toMatchObject({ packet_encoding: 'xudp' });
    expect(buildOutboundFromNode(tuic)).toMatchObject({ congestion_control: 'bbr', udp_relay_mode: 'native' });
  });

  it('uses the Hysteria2 default bandwidth for each unset or zero node value and omits zero defaults', () => {
    const settings = createDefaultSettings();
    expect(buildOutboundFromNode(hysteria2, 'proxy', settings)).toMatchObject({ up_mbps: 100, down_mbps: 100 });
    expect(buildOutboundFromNode({ ...hysteria2, upMbps: 0, downMbps: 200 }, 'proxy', settings))
      .toMatchObject({ up_mbps: 100, down_mbps: 200 });
    const bbr = buildOutboundFromNode(hysteria2, 'proxy', { hysteria2DefaultUpMbps: 0, hysteria2DefaultDownMbps: 0 });
    expect(bbr).not.toHaveProperty('up_mbps');
    expect(bbr).not.toHaveProperty('down_mbps');
  });

  it('handles HTTP and HTTPUpgrade hosts and plain connections', () => {
    expect(buildOutboundFromNode({
      ...proxy, transport: { type: 'http', host: 'one.example, two.example', path: '/h2' },
    }).transport).toEqual({ type: 'http', host: ['one.example', 'two.example'], path: '/h2' });
    expect(buildOutboundFromNode({
      ...proxy, transport: {
        type: 'httpupgrade', path: '/up', headers: { Host: 'one.example', 'X-Test': 'value' },
      },
    }).transport).toEqual({ type: 'httpupgrade', host: 'one.example', path: '/up', headers: { 'X-Test': 'value' } });
    expect(buildOutboundFromNode({ ...base, protocol: 'http', tls: { enabled: false } })).not.toHaveProperty('tls');
  });

  it('compiles VMess TCP HTTP camouflage with optional host and path', () => {
    const vmess = { ...base, protocol: 'vmess', uuid, transportHeaderType: 'http' } as const;
    expect(buildOutboundFromNode(vmess)).toMatchObject({ security: 'auto', transport: { type: 'http' } });
    expect(buildOutboundFromNode({
      ...vmess, security: ' unexpected ', transport: { type: 'tcp', host: 'a.example.com, b.example.com', path: '/proxy' },
    })).toMatchObject({ security: 'auto', transport: { type: 'http', host: ['a.example.com', 'b.example.com'], path: '/proxy' } });
    expect(buildOutboundFromNode({ ...vmess, security: '' }).security).toBe('auto');
  });

  it.each([
    { protocol: 'vless', uuid }, { protocol: 'vmess', uuid }, { protocol: 'trojan', password: 'synthetic' },
  ] as const)('compiles WebSocket early data for $protocol and preserves other query parameters', (credentials) => {
    expect(buildOutboundFromNode({
      ...base, ...credentials, transport: { type: 'ws', path: '/ws?key=a+b&ed=2048&tag=%2F', host: 'edge.example.com' },
    }).transport).toEqual({
      type: 'ws', path: '/ws?key=a+b&tag=%2F', headers: { Host: 'edge.example.com' },
      max_early_data: 2048, early_data_header_name: 'Sec-WebSocket-Protocol',
    });
  });

  it('keeps a restricted WireGuard peer in the baseline outbound', () => {
    expect(buildOutboundFromNode({ ...wireguard, allowedIps: ['192.0.2.0/24'] })).toEqual({
      type: 'wireguard', tag: 'proxy', private_key: 'test-private', local_address: wireguard.localAddress,
      mtu: 1420,
      peers: [{
        server: wireguard.server, server_port: wireguard.port, public_key: 'test-public',
        pre_shared_key: 'test-preshared', allowed_ips: ['192.0.2.0/24'], reserved: [0, 1, 2],
      }],
    });
  });

  it('reports incompatible framing instead of silently changing it', () => {
    expect(() => buildOutboundFromNode({ ...proxy, encryption: 'mock-encryption' })).toThrow(/VLESS encryption/);
    expect(() => buildOutboundFromNode({
      ...base, protocol: 'vmess', uuid, transportHeaderType: 'unknown', transport: { type: 'tcp' },
    })).toThrow(/VMess TCP header/);
  });
});

describe('Clash selector metadata', () => {
  it('hashes even arbitrary Unicode IDs into deterministic safe FNV-1a tags', () => {
    expect(proxyOutboundTag('hello')).toBe('node-a430d84680aabd0b');
    const id = ' /#🧪/示例';
    expect(proxyOutboundTag(id)).toMatch(/^node-[a-f0-9]{1,16}$/);
    expect(proxyOutboundTag(id)).toBe(proxyOutboundTag(id));
    expect(proxyOutboundTag(id)).not.toBe(proxyOutboundTag(id + '2'));
  });

  it.each([
    ['rule', true, ['rule', 'global', 'direct']],
    ['global', true, ['global', 'direct']],
    ['direct', true, ['direct']],
    ['rule', false, []],
    ['global', false, []],
    ['direct', false, ['direct']],
  ] as const)('limits %s mode switches to compiled routes (hotSwitch=%s)', (routingMode, hotSwitch, expected) => {
    const config = buildSingBoxConfig(configOptions({ routingMode }, { hotSwitch }));
    expect(extractHotSwitchMeta(JSON.stringify(config))).toEqual({
      selectorTags: new Set(hotSwitch ? [proxyOutboundTag(proxy.id)] : []),
      modes: new Set(expected),
    });
    if (routingMode === 'direct') {
      expect(config.route).toHaveProperty('final', 'direct');
      expect(config.dns).toHaveProperty('final', 'dns-direct');
      expect(JSON.stringify(config)).not.toContain('clash_mode');
    }
  });

  it('fails closed for malformed configs and ignores unrelated groups or missing modes', () => {
    for (const text of ['{', 'null', '[]', '{"outbounds":{},"route":{"rules":42}}']) {
      expect(extractHotSwitchMeta(text)).toEqual({ selectorTags: new Set(), modes: new Set() });
    }
    const mixed = {
      outbounds: [
        null, { type: 'selector', tag: 'other', outbounds: ['invalid'] },
        { type: 'urltest', tag: 'proxy', outbounds: ['invalid'] },
        { type: 'selector', tag: 'proxy', outbounds: [null, 5, 'tag', 'tag'] },
      ],
      route: { rules: [null, { clash_mode: 'Global' }] },
      experimental: { clash_api: { default_mode: 'Rule' } },
    };
    expect(extractHotSwitchMeta(JSON.stringify(mixed))).toEqual({ selectorTags: new Set(['tag']), modes: new Set() });
  });
});

describe.each(['1.11', 'modern'] as const)('hot switching (%s)', (schema) => {
  const modern = schema === 'modern';
  const hot = { schema, hotSwitch: true };
  const activeTag = proxyOutboundTag(proxy.id);
  const blocked = modern ? { action: 'reject' } : { action: 'route', outbound: 'block' };
  const hijack = modern ? { action: 'hijack-dns' } : { action: 'route', outbound: 'dns-out' };

  it('puts exact Windows TUN paths before sniff and QUIC blocks without changing hot switches', () => {
    const paths = ['C:\\Test\\sing-box.exe', 'C:\\Test 2\\sing-box.exe'];
    const secondary = { ...tuic, id: 'secondary' };
    const options = configOptions({ tunEnabled: true, blockQuic: true }, {
      ...hot, platform: 'windows', nodes: [proxy, secondary],
    });
    const config = buildSingBoxConfig({ ...options, bypassProcessPaths: [` ${paths[0]} `, '', ...paths] });
    const { rules } = config.route as { rules: object[] };
    expect(rules.slice(0, 2)).toEqual([
      { process_path: paths, action: 'route', outbound: 'direct' }, { action: 'sniff' },
    ]);
    expect(rules.slice(2)).toContainEqual({ protocol: 'quic', ...blocked });
    expect(buildSingBoxConfig(options).route).toHaveProperty('rules', rules.slice(1));
    expect(extractHotSwitchMeta(JSON.stringify(config))).toEqual({
      selectorTags: new Set([activeTag, proxyOutboundTag(secondary.id)]),
      modes: new Set(['rule', 'global', 'direct']),
    });
  });

  it.each([
    ['windows', false, 'C:\\Test\\sing-box.exe'], ['android', true, '/test/sing-box'], ['windows', true, '  '],
  ] as const)('ignores inapplicable bypass paths on %s with TUN=%s', (platform, tunEnabled, path) => {
    const options = configOptions({ tunEnabled }, { ...hot, platform });
    expect(buildSingBoxConfig({ ...options, bypassProcessPaths: [path] })).toStrictEqual(buildSingBoxConfig(options));
  });

  it.each([
    [true, true], [false, true], [true, false], [false, false],
  ])('orders mode overrides and rule targets with bypassLan=%s, blockQuic=%s', (bypassLan, blockQuic) => {
    const config = buildSingBoxConfig(configOptions({ bypassLan, blockQuic, tunEnabled: true }, {
      ...hot, rules: [rule('custom')], scenarios: [scenario('site')],
    }));
    const quic = { protocol: 'quic', ...blocked };
    expect(config.route).toHaveProperty('rules', [
      { action: 'sniff' }, { protocol: 'dns', ...hijack }, { port: 53, ...hijack },
      { clash_mode: 'Direct', action: 'route', outbound: 'direct' },
      { protocol: 'stun', ...blocked },
      { network: 'udp', port: [3478, 5349, 19302], ...blocked },
      ...(bypassLan ? [
        expect.objectContaining({ domain: ['localhost'], outbound: 'direct' }),
        { ip_is_private: true, action: 'route', outbound: 'direct' },
      ] : []),
      ...(blockQuic ? [{ clash_mode: 'Global', ...quic }] : []),
      { clash_mode: 'Global', action: 'route', outbound: 'proxy' },
      { domain: ['custom.example'], action: 'route', outbound: 'direct' },
      ...(blockQuic ? [{ domain_suffix: ['site.example'], ...quic }] : []),
      { domain_suffix: ['site.example'], action: 'route', outbound: 'proxy' },
      ...(blockQuic ? [quic] : []),
    ]);
    expect(config.route).toHaveProperty('final', 'proxy');
    expect(config.dns).toHaveProperty('servers.0.detour', 'proxy');
  });

  it.each([false, true])('preserves local DNS, AAAA filtering and Global fallback with FakeIP=%s', (fakeIpEnabled) => {
    const config = buildSingBoxConfig(configOptions({
      fakeIpEnabled, bypassChina: true, chinaRuleSetUrls: [],
    }, { ...hot, rules: [rule('custom')] }));
    const ruleMode = fakeIpEnabled ? { clash_mode: 'Rule' } : {};
    expect(config.dns).toHaveProperty('rules', [
      ...(!modern ? [{ outbound: 'any', action: 'route', server: 'dns-direct' }] : []),
      expect.objectContaining({ domain: ['localhost'], server: 'dns-local' }),
      modern ? { query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' }
        : { query_type: ['AAAA'], action: 'route', server: 'dns-no-aaaa' },
      { clash_mode: 'Direct', action: 'route', server: 'dns-direct' },
      ...(!fakeIpEnabled ? [{ clash_mode: 'Global', action: 'route', server: 'dns-remote' }] : []),
      { ...ruleMode, domain: ['custom.example'], action: 'route', server: 'dns-direct' },
      { ...ruleMode, ...googleDns }, { ...ruleMode, ...fallbackDns },
      ...(fakeIpEnabled ? [{ query_type: ['A'], action: 'route', server: 'dns-fakeip' }] : []),
    ]);
    expect(config.dns).toHaveProperty('final', 'dns-remote');
  });

  it('reuses a single tag per node across the selector, groups, rules and scenarios', () => {
    const secondary = { ...proxy, id: 'secondary' };
    const secondaryTag = proxyOutboundTag(secondary.id);
    const config = buildSingBoxConfig(configOptions({ blockQuic: false }, {
      ...hot, nodes: [secondary, proxy, secondary, proxy],
      rules: [rule('active', { action: 'proxy', targetNodeId: proxy.id })],
      scenarios: [
        scenario('pinned', { target: { type: 'node', nodeId: secondary.id } }),
        scenario('members', { target: { type: 'group', groupId: proxy.groupId } }),
      ],
    }));
    const outbounds = config.outbounds as { type: string; tag: string }[];
    expect(outbounds[0]).toEqual({
      type: 'selector', tag: 'proxy', outbounds: [activeTag, secondaryTag], default: activeTag,
    });
    expect(outbounds.find(({ type }) => type === 'urltest')).toMatchObject({ outbounds: [secondaryTag, activeTag] });
    expect(new Set(outbounds.map(({ tag }) => tag)).size).toBe(outbounds.length);
    expect(config.route).toHaveProperty('rules', expect.arrayContaining([
      { domain: ['active.example'], action: 'route', outbound: activeTag },
      { domain_suffix: ['pinned.example'], action: 'route', outbound: secondaryTag },
    ]));
  });

  it('skips unused WireGuard peers and invalid nodes, retaining explicit references and all protocols', () => {
    const options = allProtocolOptions();
    const unused = { ...wireguard, id: 'unused', privateKey: Buffer.alloc(32, 1).toString('base64'),
      peerPublicKey: Buffer.alloc(32, 2).toString('base64'), preSharedKey: undefined };
    const config = buildSingBoxConfig({
      ...options, ...hot,
      nodes: [...options.nodes, unused, { ...proxy, id: 'invalid', port: 0 }],
      rules: [rule('unused', { enabled: false, action: 'proxy', targetNodeId: unused.id })],
    });
    const members = options.nodes.map(({ id }) => proxyOutboundTag(id));
    expect(config).toHaveProperty('outbounds.0.outbounds', members);
    expect(JSON.stringify(config)).not.toContain(proxyOutboundTag(unused.id));
    const outbounds = config.outbounds as { tag: string }[];
    const endpoints = (config.endpoints ?? []) as { tag: string }[];
    const tags = [...outbounds, ...endpoints].map(({ tag }) => tag);
    expect(new Set(tags).size).toBe(tags.length);
    expect(tags).toEqual(expect.arrayContaining(members));
    expect(config.route).toHaveProperty('rule_set.0.download_detour', 'proxy');
    const active = buildSingBoxConfig(configOptions({}, { ...hot, node: unused }));
    expect(active).toHaveProperty('outbounds.0.outbounds', [proxyOutboundTag(unused.id)]);
  });

  it.each(['192.0.2.53', ' udp://192.0.2.53 ', 'UDP://192.0.2.53', 'tcp://192.0.2.53', 'local'])(
    'keeps HTTP out of UDP DNS selectors for %s', (dnsRemote) => {
      const http: ProxyNode = { ...base, id: 'http', protocol: 'http' };
      const config = buildSingBoxConfig(configOptions({ dnsRemote }, { ...hot, nodes: [http] }));
      const eligible = dnsRemote.startsWith('tcp:') || dnsRemote === 'local';
      expect(config).toHaveProperty('outbounds.0.outbounds', eligible ? [activeTag, proxyOutboundTag(http.id)] : [activeTag]);
      if (!eligible) expect(JSON.stringify(config)).not.toContain(proxyOutboundTag(http.id));
    },
  );

  it('caps selector members while prioritizing active and same-group nodes and preserving explicit targets', () => {
    const others = Array.from({ length: 260 }, (_, i) => ({ ...proxy, id: `candidate-${i}`, groupId: 'other' }));
    const sibling = { ...proxy, id: 'sibling' };
    const lastTag = proxyOutboundTag(others[259].id);
    const config = buildSingBoxConfig(configOptions({}, {
      ...hot, nodes: [...others, sibling, proxy], rules: [rule('pinned', { action: 'proxy', targetNodeId: others[259].id })],
    }));
    expect(config).toHaveProperty('outbounds.0.outbounds', [
      activeTag, proxyOutboundTag(sibling.id), ...others.slice(0, 254).map(({ id }) => proxyOutboundTag(id)),
    ]);
    expect(config.route).toHaveProperty('rules', expect.arrayContaining([
      { domain: ['pinned.example'], action: 'route', outbound: lastTag },
    ]));
    expect(JSON.stringify(config)).not.toContain(proxyOutboundTag(others[254].id));
  });
});

describe('buildSingBoxConfig', () => {
  it('honors an explicit log level', () => {
    const config = buildSingBoxConfig(configOptions({}, { logLevel: 'debug' }));
    expect(config.log).toEqual({ level: 'debug', timestamp: true });
  });

  it('builds the baseline runtime, with only local listeners by default', () => {
    const options = configOptions({
      dnsDirect: 'tcp://192.0.2.53', dnsRemote: 'https://dns.example.com/dns-query',
    });
    expect(buildSingBoxConfig(options)).toMatchObject({
      log: { level: 'warn', timestamp: true },
      dns: {
        final: 'dns-remote', reverse_mapping: true,
        servers: [
          { tag: 'dns-remote', address: 'https://dns.example.com/dns-query', detour: 'proxy', address_resolver: 'dns-direct' },
          { tag: 'dns-direct', address: 'tcp://192.0.2.53', detour: 'direct' },
          { tag: 'dns-local', address: 'local', detour: 'direct' },
          { tag: 'dns-no-aaaa', address: 'rcode://success' },
        ],
      },
      inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 10808 }],
      outbounds: [
        { type: 'vless', tag: 'proxy', uuid },
        { type: 'direct', tag: 'direct' },
        { type: 'block', tag: 'block' },
        { type: 'dns', tag: 'dns-out' },
      ],
      route: {
        final: 'proxy',
        rules: [
          { action: 'sniff' },
          { action: 'route', port: 53, outbound: 'dns-out' },
          { protocol: 'stun', action: 'route', outbound: 'block' },
          { network: 'udp', port: [3478, 5349, 19302], action: 'route', outbound: 'block' },
          { domain: ['localhost'], domain_suffix: ['.localhost', '.local', '.lan', '.home.arpa'],
            action: 'route', outbound: 'direct' },
          { action: 'route', ip_is_private: true, outbound: 'direct' },
          legacyQuic,
        ],
      },
      experimental: {
        clash_api: { external_controller: '127.0.0.1:19090', secret: 'test-api-secret', default_mode: 'Rule' },
      },
    });
    expect(buildSingBoxConfig(options).dns).not.toHaveProperty('fakeip');
  });

  it('orders enabled rules by priority, validates numeric ports, and appends presets', () => {
    const rules = [
      rule('process', { priority: 20, matchType: 'process_name', values: ['example.exe'] }),
      rule('domain-suffix', { priority: 2, matchType: 'domain_suffix', values: ['.example.net'], action: 'proxy' }),
      rule('skip', { enabled: false }),
      rule('domain-keyword', { priority: 3, matchType: 'domain_keyword', values: ['  track ', 'track', ' '], action: 'block' }),
      rule('invalid-port', { priority: 3, matchType: 'port', values: ['0', '65536', 'foo', '9-8'] }),
      rule('port', { priority: 4, matchType: 'port', values: ['443', '8000-8002', 'frog'] }),
      rule('cidr', { priority: 5, matchType: 'ip_cidr', values: ['192.0.2.0/24', '2001:db8::/32'] }),
      rule('domain', { priority: 6 }),
    ];
    const settings = {
      bypassChina: true, blockAds: true, bypassLan: false,
      chinaRuleSetUrls: ['https://example.net/china.srs', 'https://example.org/geoip.srs'],
      adRuleSetUrls: ['https://example.net/ads.srs'],
    };
    const compiled = buildSingBoxConfig(configOptions(settings, { rules })).route as {
      rule_set: Array<{ tag: string }>;
    };
    const [ads, china, geoip] = compiled.rule_set.map(({ tag }) => tag);
    expect(compiled).toEqual({
      final: 'proxy',
      rules: [
        { action: 'sniff' },
        { port: 53, action: 'route', outbound: 'dns-out' },
        { protocol: 'stun', action: 'route', outbound: 'block' },
        { network: 'udp', port: [3478, 5349, 19302], action: 'route', outbound: 'block' },
        { domain_suffix: ['.example.net'], ...legacyQuic },
        { domain_suffix: ['.example.net'], action: 'route', outbound: 'proxy' },
        { domain_keyword: ['track'], action: 'route', outbound: 'block' },
        { port: [443], port_range: ['8000:8002'], action: 'route', outbound: 'direct' },
        { ip_cidr: ['192.0.2.0/24', '2001:db8::/32'], action: 'route', outbound: 'direct' },
        { domain: ['domain.example'], action: 'route', outbound: 'direct' },
        { process_name: ['example.exe'], action: 'route', outbound: 'direct' },
        { rule_set: [ads], action: 'route', outbound: 'block' },
        { domain_suffix: GOOGLE_PROXY_DOMAINS, ...legacyQuic },
        googleRoute,
        fallbackRoute,
        { rule_set: [china, geoip], action: 'route', outbound: 'direct' },
        legacyQuic,
      ],
      rule_set: [
        { type: 'remote', format: 'binary', tag: ads, url: 'https://example.net/ads.srs', download_detour: 'proxy', update_interval: '1d' },
        { type: 'remote', format: 'binary', tag: china, url: 'https://example.net/china.srs', download_detour: 'proxy', update_interval: '1d' },
        { type: 'remote', format: 'binary', tag: geoip, url: 'https://example.org/geoip.srs', download_detour: 'proxy', update_interval: '1d' },
      ],
    });
    expect(rules[0].id).toBe('process');
  });

  it.each([
    ['global', 'proxy', 'dns-remote', 'Global'],
    ['direct', 'direct', 'dns-direct', 'Direct'],
  ] as const)('selects the default routes in %s mode without custom rules or presets', (routingMode, outbound, dns, mode) => {
    const config = buildSingBoxConfig(configOptions({
      routingMode, bypassLan: false, bypassChina: true, blockAds: true,
    }, { rules: [rule('test')] }));
    expect(config.route).toEqual({ final: outbound, rules: [
      { action: 'sniff' },
      { port: 53, action: 'route', outbound: 'dns-out' },
      ...(routingMode === 'global' ? [
        { protocol: 'stun', action: 'route', outbound: 'block' },
        { network: 'udp', port: [3478, 5349, 19302], action: 'route', outbound: 'block' },
        legacyQuic,
      ] : []),
    ] });
    expect(config.dns).toHaveProperty('final', dns);
    expect(config.experimental).toHaveProperty('clash_api.default_mode', mode);
  });

  it.each(['rule', 'global'] as const)('honors the STUN opt-out in %s mode', (routingMode) => {
    const config = buildSingBoxConfig(configOptions({ routingMode, blockWebRtcStun: false, bypassLan: false }, {
      schema: 'modern',
    }));
    expect(config.route).toHaveProperty('rules', [{ action: 'sniff' }, { port: 53, action: 'hijack-dns' }, modernQuic]);
  });

  it.each([
    ['windows', false, true],
    ['windows', true, true],
    ['android', false, false],
    ['android', true, false],
    [undefined, false, false],
    [undefined, true, true],
  ] as const)('selects interface monitoring for %s with TUN=%s', (platform, tunEnabled, enabled) => {
    const { route } = buildSingBoxConfig(configOptions({ tunEnabled }, { platform, schema: 'modern' }));
    if (enabled) expect(route).toHaveProperty('auto_detect_interface', true);
    else expect(route).not.toHaveProperty('auto_detect_interface');
  });

  it('enables TUN, LAN binding and fake IP with IPv4-only defaults and an independent Clash API binding', () => {
    const config = buildSingBoxConfig(configOptions({
      allowLan: true, tunEnabled: true, tunStack: 'gvisor', tunMtu: 1400, fakeIpEnabled: true,
    }, { platform: 'windows' }));
    expect(config.inbounds).toEqual([
      { type: 'mixed', tag: 'mixed-in', listen: '0.0.0.0', listen_port: 10808 },
      {
        type: 'tun', tag: 'tun-in', address: ['172.19.0.1/30'],
        stack: 'gvisor', mtu: 1400, auto_route: true, strict_route: true,
      },
    ]);
    expect(config.route).toHaveProperty('auto_detect_interface', true);
    expect(config.route).toHaveProperty('rules.0', { action: 'sniff' });
    expect(config.route).toHaveProperty('rules.1', { protocol: 'dns', action: 'route', outbound: 'dns-out' });
    expect(config.experimental).toHaveProperty('clash_api.external_controller', '127.0.0.1:19090');
    expect(config.dns).toMatchObject({
      strategy: 'ipv4_only',
      fakeip: { enabled: true, inet4_range: '198.18.0.0/15' },
    });
    expect(config.dns).not.toHaveProperty('fakeip.inet6_range');
    expect(config.dns).toHaveProperty('rules.2', { query_type: ['AAAA'], action: 'route', server: 'dns-no-aaaa' });
    expect(config.dns).toHaveProperty('rules.3', { query_type: ['A'], action: 'route', server: 'dns-fakeip' });
  });

  it.each(['1.11', 'modern'] as const)('adds IPv6 TUN and prefers IPv4 DNS only when ipv6Enabled is true (%s)', (schema) => {
    const config = buildSingBoxConfig(configOptions({
      tunEnabled: true, fakeIpEnabled: true, ipv6Enabled: true,
    }, { platform: schema === '1.11' ? 'android' : 'windows', schema }));
    expect(config.inbounds).toHaveProperty('1.address', ['172.19.0.1/30', 'fdfe:dcba:9876::1/126']);
    expect(config.dns).toHaveProperty('strategy', 'prefer_ipv4');
    expect(config.dns).not.toHaveProperty('rules', expect.arrayContaining([
      expect.objectContaining({ query_type: ['AAAA'] }),
    ]));
    expect(config.dns).toHaveProperty('rules', expect.arrayContaining([
      { query_type: ['A', 'AAAA'], action: 'route', server: 'dns-fakeip' },
    ]));
    if (schema === 'modern') {
      expect(config.route).toHaveProperty('default_domain_resolver', { server: 'dns-direct', strategy: 'prefer_ipv4' });
      expect(config.dns).toHaveProperty('servers', expect.arrayContaining([
        { type: 'fakeip', tag: 'dns-fakeip', inet4_range: '198.18.0.0/15', inet6_range: '2001:2::/48' },
      ]));
    } else {
      expect(config.dns).toHaveProperty('fakeip', { enabled: true, inet4_range: '198.18.0.0/15', inet6_range: '2001:2::/48' });
    }
  });

  it('uses Android package selectors in TUN and app rules', () => {
    const config = buildSingBoxConfig(configOptions({
      tunEnabled: true, perAppProxy: { mode: 'exclude', packages: ['net.example.app', 'net.example.app'] },
    }, {
      platform: 'android',
      rules: [rule('package', { matchType: 'process_name', values: ['net.example.app'] })],
    }));
    expect(config.inbounds).toHaveProperty('1.exclude_package', ['net.example.app']);
    expect(config.inbounds).toHaveProperty('1.mtu', 1400);
    expect(config.route).not.toHaveProperty('auto_detect_interface');
    expect(config.route).toHaveProperty('rules.5', {
      package_name: ['net.example.app'], action: 'route', outbound: 'direct',
    });
  });

  it.each([
    ['android', undefined, 1400],
    ['android', 1500, 1500],
    ['android', 9000, 9000],
    ['android', 1420, 1420],
    ['windows', 1420, 9000],
  ] as const)('chooses the TUN MTU for %s with androidTunMtu %s', (platform, androidTunMtu, mtu) => {
    const config = buildSingBoxConfig(configOptions({ tunEnabled: true, androidTunMtu }, { platform }));
    expect(config.inbounds).toHaveProperty('1.mtu', mtu);
  });

  it('uses a WireGuard endpoint, typed DNS and rule actions in modern mode', () => {
    const config = buildSingBoxConfig(configOptions({
      fakeIpEnabled: true, ipv6Enabled: true, dnsDirect: '[2001:db8::53]:53', dnsRemote: 'https://dns.example.com:8443/resolve?tenant=test',
    }, { node: wireguard, schema: 'modern', rules: [rule('blocked', { action: 'block' })] }));
    expect(config).toMatchObject({
      outbounds: [{ type: 'direct', tag: 'direct' }],
      endpoints: [{
        type: 'wireguard', tag: 'proxy', address: wireguard.localAddress, mtu: 1420,
        peers: [{
          address: wireguard.server, port: wireguard.port, public_key: 'test-public',
          allowed_ips: ['0.0.0.0/0', '::/0'], reserved: [0, 1, 2],
        }],
      }],
      dns: {
        final: 'dns-remote',
        servers: [
          {
            type: 'https', tag: 'dns-remote', server: 'dns.example.com', server_port: 8443,
            path: '/resolve?tenant=test', detour: 'proxy', domain_resolver: 'dns-direct',
          },
          { type: 'udp', tag: 'dns-direct', server: '2001:db8::53', server_port: 53 },
          { type: 'local', tag: 'dns-local' },
          { type: 'fakeip', tag: 'dns-fakeip', inet4_range: '198.18.0.0/15', inet6_range: '2001:2::/48' },
        ],
      },
      route: {
        final: 'proxy', default_domain_resolver: { server: 'dns-direct', strategy: 'prefer_ipv4' },
        rules: [
          { action: 'sniff' },
          { port: 53, action: 'hijack-dns' },
          { protocol: 'stun', action: 'reject' },
          { network: 'udp', port: [3478, 5349, 19302], action: 'reject' },
          { domain: ['blocked.example'], action: 'reject' },
          { domain: ['localhost'], domain_suffix: ['.localhost', '.local', '.lan', '.home.arpa'],
            action: 'route', outbound: 'direct' },
          { ip_is_private: true, action: 'route', outbound: 'direct' },
          modernQuic,
        ],
      },
    });
    expect(config.dns).not.toHaveProperty('fakeip');
  });

  it('preserves a configured WireGuard keepalive with the endpoint available in 1.11', () => {
    const node: ProxyNode = { ...wireguard, allowedIps: ['192.0.2.0/24'], persistentKeepaliveInterval: 25 };
    const config = buildSingBoxConfig(configOptions({}, { node }));
    const probe = buildProbeBatchConfig({ nodes: [node], startPort: 25000 });
    const peer = { allowed_ips: ['192.0.2.0/24'], persistent_keepalive_interval: 25 };
    expect(config.endpoints).toMatchObject([{ tag: 'proxy', peers: [peer] }]);
    expect(config.outbounds).toMatchObject([{ type: 'direct' }, { type: 'block' }, { type: 'dns' }]);
    expect(probe.config.endpoints).toMatchObject([{ tag: 'probe-node-1', peers: [peer] }]);
    expect(() => buildOutboundFromNode(node)).toThrow(/keepalive requires an endpoint/);
  });
});

describe('scenario routing', () => {
  const pinned: ProxyNode = { ...proxy, id: 'pinned', groupId: 'single' };
  const wg: ProxyNode = {
    ...wireguard, id: 'wg', privateKey: Buffer.alloc(32, 1).toString('base64'),
    peerPublicKey: Buffer.alloc(32, 2).toString('base64'), preSharedKey: undefined,
  };

  it('installs six disabled curated presets and compiles all of them when enabled', () => {
    const scenarios = createDefaultScenarioRules();
    expect(scenarios.map(({ presetKey }) => presetKey)).toEqual(['ai', 'youtube', 'streaming', 'github', 'telegram', 'google']);
    expect(scenarios.every(({ enabled, target }) => !enabled && target.type === 'proxy')).toBe(true);
    expect(scenarios.map(({ ruleSetUrls }) => ruleSetUrls.length)).toEqual([3, 1, 3, 1, 2, 1]);
    expect(buildSingBoxConfig(configOptions({}, { scenarios })).route).not.toHaveProperty('rule_set');
    const active = scenarios.map((item) => ({ ...item, enabled: true }));
    const config = buildSingBoxConfig(configOptions({}, { scenarios: active }));
    expect(config.route).toHaveProperty('rule_set.length', 11);
    expect(config.experimental).toHaveProperty('cache_file', { enabled: true });
  });

  it('provides expanded AI, Google and developer defaults', () => {
    const defaults = createDefaultScenarioRules();
    const ai = defaults.find(({ presetKey }) => presetKey === 'ai')!;
    expect(ai.extraDomainSuffixes).toEqual(expect.arrayContaining([
      'openai.com', 'chatgpt.com', 'oaistatic.com', 'oaiusercontent.com', 'auth0.com', 'sora.com',
      'anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com', 'intercom.io', 'intercomcdn.com',
      'statsig.com', 'featuregates.org',
      'gemini.google.com', 'aistudio.google.com', 'generativelanguage.googleapis.com', 'makersuite.google.com',
      'deepmind.com', 'deepmind.google', 'notebooklm.google.com', 'labs.google',
      'proactivebackend-pa.googleapis.com', 'alkalimakersuite-pa.clients6.google.com',
      'perplexity.ai', 'x.ai', 'grok.com', 'mistral.ai', 'cursor.com', 'cursor.sh', 'cursor-cdn.com',
      'poe.com', 'copilot.microsoft.com', 'challenges.cloudflare.com',
    ]));
    expect(defaults.find(({ presetKey }) => presetKey === 'google')?.ruleSetUrls)
      .toEqual(['https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-google.srs']);
    expect(defaults.find(({ presetKey }) => presetKey === 'github')?.extraDomainSuffixes).toEqual([
      'npmjs.org', 'npmjs.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
      'docker.io', 'docker.com', 'ghcr.io', 'gcr.io', 'crates.io',
    ]);
  });

  it('merges v0.1.3 presets into v0.1.1 state while keeping user edits', () => {
    const [ai, youtube, streaming, github, telegram] = createDefaultScenarioRules();
    const savedAi = scenario('saved-ai', {
      presetKey: 'ai', name: 'My AI route', description: 'Personal configuration', priority: 42,
      target: { type: 'node', nodeId: 'saved-node' },
      ruleSetUrls: [
        'https://example.net/mirror/https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-openai.srs',
        'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/anthropic.srs',
        'https://example.net/personal.srs',
      ],
      extraDomainSuffixes: ['openai.com', 'custom.example'],
    });
    const savedGitHub = scenario('saved-dev', {
      presetKey: 'github', enabled: false, name: 'Developer tools', priority: 3,
      target: { type: 'group', groupId: 'custom', strategy: 'first' },
      ruleSetUrls: ['https://cdn.jsdelivr.net/gh/SagerNet/sing-geosite@rule-set/geosite-github.srs'],
      extraDomainSuffixes: ['dev.example'],
    });
    const custom = scenario('google');
    const saved = { ...createInitialState(), routingPresetVersion: undefined, scenarios: [savedAi, youtube, streaming, savedGitHub, telegram, custom] };
    const migrated = normalizePersistedState(saved);
    expect(migrated.scenarios).toEqual([
      {
        ...savedAi, ruleSetUrls: [...savedAi.ruleSetUrls, ai.ruleSetUrls[2]],
        extraDomainSuffixes: ['openai.com', 'custom.example', ...ai.extraDomainSuffixes!.slice(1)],
      },
      youtube,
      streaming,
      { ...savedGitHub, extraDomainSuffixes: ['dev.example', ...github.extraDomainSuffixes!] },
      telegram,
      custom,
      expect.objectContaining({
        id: 'google-2', presetKey: 'google', enabled: false, priority: 43, target: { type: 'proxy' },
      }),
    ]);
    expect(normalizePersistedState(migrated)).toEqual(migrated);
    expect(savedAi.ruleSetUrls).toHaveLength(3);
    expect(savedGitHub.extraDomainSuffixes).toEqual(['dev.example']);
    expect(normalizePersistedState({ ...saved, scenarios: [] }).scenarios).toEqual(createDefaultScenarioRules());
    // Once migrated, user deletions from preset matchers stay deleted on reload.
    const trimmedStreaming = { ...streaming, ruleSetUrls: [streaming.ruleSetUrls[0]] };
    const edited = { ...migrated, scenarios: migrated.scenarios!.map((item) => item.id === streaming.id ? trimmedStreaming : item) };
    expect(normalizePersistedState(edited).scenarios!.find((item) => item.id === streaming.id)?.ruleSetUrls)
      .toEqual([streaming.ruleSetUrls[0]]);
  });

  it('reuses the main outbound and WireGuard endpoint across targets and shares one urltest group', () => {
    const nodeTarget = { type: 'node', nodeId: wg.id } as const;
    const groupTarget = { type: 'group', groupId: proxy.groupId } as const;
    const config = buildSingBoxConfig(configOptions({ ruleSetUrlTestInterval: '5m' }, {
      schema: 'modern', nodes: [wg, proxy, wg, pinned],
      scenarios: [
        scenario('fastest', { target: groupTarget }),
        scenario('also-fastest', { target: groupTarget }),
        scenario('wg', { target: nodeTarget }),
        scenario('first', { target: { ...groupTarget, strategy: 'first' } }),
        scenario('single', { target: { ...groupTarget, groupId: pinned.groupId } }),
      ],
      rules: [
        rule('main', { action: 'proxy', targetNodeId: proxy.id }),
        rule('wg-rule', { action: 'proxy', targetNodeId: wg.id, targetGroupId: pinned.groupId }),
        rule('group-rule', { action: 'proxy', targetGroupId: groupTarget.groupId }),
      ],
    }));
    expect(config.outbounds).toMatchObject([
      { tag: 'proxy', type: 'vless' },
      { tag: 'direct', type: 'direct' },
      { tag: 'group-manual', type: 'urltest', outbounds: ['node-1', 'proxy'],
        url: createDefaultSettings().delayTestUrl, interval: '5m', tolerance: 50 },
      { tag: 'node-4', type: 'vless' },
    ]);
    expect(config.endpoints).toMatchObject([{ type: 'wireguard', tag: 'node-1' }]);
    expect(config.route).toHaveProperty('rules', [
      { action: 'sniff' },
      { port: 53, action: 'hijack-dns' },
      { protocol: 'stun', action: 'reject' },
      { network: 'udp', port: [3478, 5349, 19302], action: 'reject' },
      { domain: ['main.example'], ...modernQuic },
      { domain: ['main.example'], action: 'route', outbound: 'proxy' },
      { domain: ['wg-rule.example'], ...modernQuic },
      { domain: ['wg-rule.example'], action: 'route', outbound: 'node-1' },
      { domain: ['group-rule.example'], ...modernQuic },
      { domain: ['group-rule.example'], action: 'route', outbound: 'group-manual' },
      { domain: ['localhost'], domain_suffix: ['.localhost', '.local', '.lan', '.home.arpa'],
        action: 'route', outbound: 'direct' },
      { ip_is_private: true, action: 'route', outbound: 'direct' },
      ...[
        ['fastest', 'group-manual'], ['also-fastest', 'group-manual'], ['wg', 'node-1'],
        ['first', 'node-1'], ['single', 'node-4'],
      ].flatMap(([name, outbound]) => [
        { domain_suffix: [`${name}.example`], ...modernQuic },
        { domain_suffix: [`${name}.example`], action: 'route', outbound },
      ]),
      modernQuic,
    ]);
  });

  it('skips malformed secondary nodes and falls back through group, then main proxy', () => {
    const bad: ProxyNode = { ...proxy, id: 'bad', encryption: 'unsupported', groupId: 'empty' };
    const invalidPort = { ...pinned, id: 'bad-port', port: 0 };
    const group = { id: 'single', name: 'Single', enabled: true, autoUpdateIntervalHours: 0, lastUpdatedAt: null };
    const config = buildSingBoxConfig(configOptions({ bypassLan: false }, {
      schema: 'modern', nodes: [bad, invalidPort, pinned], groups: [group, { ...group, id: 'empty' }],
      rules: [
        rule('missing', { action: 'proxy', targetNodeId: 'deleted', targetGroupId: 'single' }),
        rule('bad-node', { action: 'proxy', targetNodeId: bad.id }),
        rule('ignore-target', { action: 'direct', targetNodeId: bad.id }),
      ],
      scenarios: [
        scenario('empty', { target: { type: 'group', groupId: 'empty' } }),
        scenario('deleted', { target: { type: 'group', groupId: proxy.groupId } }),
        scenario('bad-port', { target: { type: 'node', nodeId: invalidPort.id } }),
        scenario('blocked', { target: { type: 'block' } }),
      ],
    }));
    expect(config.outbounds).toMatchObject([{ tag: 'proxy' }, { tag: 'direct' }, { tag: 'node-3' }]);
    expect(config.route).toHaveProperty('rules', [
      { action: 'sniff' },
      { port: 53, action: 'hijack-dns' },
      { protocol: 'stun', action: 'reject' },
      { network: 'udp', port: [3478, 5349, 19302], action: 'reject' },
      { domain: ['missing.example'], ...modernQuic },
      { domain: ['missing.example'], action: 'route', outbound: 'node-3' },
      { domain: ['bad-node.example'], ...modernQuic },
      { domain: ['bad-node.example'], action: 'route', outbound: 'proxy' },
      { domain: ['ignore-target.example'], action: 'route', outbound: 'direct' },
      { domain_suffix: ['empty.example'], ...modernQuic },
      { domain_suffix: ['empty.example'], action: 'route', outbound: 'proxy' },
      { domain_suffix: ['deleted.example'], ...modernQuic },
      { domain_suffix: ['deleted.example'], action: 'route', outbound: 'proxy' },
      { domain_suffix: ['bad-port.example'], ...modernQuic },
      { domain_suffix: ['bad-port.example'], action: 'route', outbound: 'proxy' },
      { domain_suffix: ['blocked.example'], action: 'reject' },
      modernQuic,
    ]);
  });

  it('uses the first valid group member without compiling later members or creating a urltest', () => {
    const first = { ...pinned, groupId: proxy.groupId };
    const invalid = { ...pinned, id: 'bad', groupId: proxy.groupId, port: 0 };
    const config = buildSingBoxConfig(configOptions({}, {
      schema: 'modern', nodes: [invalid, first, proxy, wg],
      scenarios: [scenario('first', { target: { type: 'group', groupId: proxy.groupId, strategy: 'first' } })],
    }));
    expect(config.outbounds).toMatchObject([{ tag: 'proxy' }, { tag: 'direct' }, { tag: 'node-2' }]);
    expect(config.endpoints).toBeUndefined();
    expect(config.route).toHaveProperty('rules', expect.arrayContaining([
      { domain_suffix: ['first.example'], action: 'route', outbound: 'node-2' },
    ]));
  });

  it('generates distinct safe tags for group IDs that sanitize identically and defaults the interval', () => {
    const groupIds = ['group one', 'group/one'];
    const nodes = groupIds.flatMap((groupId) =>
      [1, 2].map((index) => ({ ...pinned, id: `${groupId}/${index}`, groupId })));
    const scenarios = groupIds.map((groupId, index) =>
      scenario(`group-${index}`, { target: { type: 'group', groupId } }));
    const config = buildSingBoxConfig(configOptions({ ruleSetUrlTestInterval: undefined }, { nodes, scenarios }));
    expect(config.outbounds).toEqual(expect.arrayContaining([
      expect.objectContaining({ tag: 'group-group-one', outbounds: ['node-1', 'node-2'], interval: '3m' }),
      expect.objectContaining({ tag: 'group-group-one-2', outbounds: ['node-3', 'node-4'], interval: '3m' }),
    ]));
  });

  it.each([
    { ...wg, privateKey: 'invalid-key' },
    { ...wg, localAddress: ['2001:db8::1/129'] },
    { ...proxy, flow: 'unsupported' },
    { ...proxy, protocol: 'shadowsocks', method: 'unsupported', password: 'fixture' },
    { ...proxy, protocol: 'hysteria2', obfs: 'unsupported', password: 'fixture' },
  ] satisfies ProxyNode[])('rejects invalid secondary $protocol settings before startup', (node) => {
    const secondary = { ...node, id: 'invalid-settings' };
    const config = buildSingBoxConfig(configOptions({}, {
      schema: 'modern', nodes: [secondary],
      scenarios: [scenario('fallback', { target: { type: 'node', nodeId: secondary.id } })],
    }));
    expect(config.outbounds).toMatchObject([{ tag: 'proxy' }, { tag: 'direct' }]);
    expect(config.endpoints).toBeUndefined();
    expect(config.route).toHaveProperty('rules', expect.arrayContaining([
      { domain_suffix: ['fallback.example'], action: 'route', outbound: 'proxy' },
    ]));
  });

  it('deduplicates HTTPS .srs files across ordered presets and emits domain rules with OR semantics', () => {
    const shared = 'https://example.com/shared.srs?version=1';
    const china = 'https://example.com/china.srs';
    const mirror = 'https://example.net/mirror/';
    const config = buildSingBoxConfig(configOptions({
      tunEnabled: true, blockAds: true, bypassChina: true, adRuleSetUrls: [shared],
      chinaRuleSetUrls: [china, shared], ruleSetMirrorPrefix: mirror,
    }, {
      schema: 'modern', nodes: [pinned], rules: [rule('custom')],
      cacheFilePath: 'runtime/cache.db',
      scenarios: [
        scenario('later', { priority: 2, ruleSetUrls: [shared], target: { type: 'direct' } }),
        scenario('early', {
          priority: 1, ruleSetUrls: [shared, shared, 'http://example.com/bad.srs',
            'https://example.com/bad.json', 'file:///bad.srs'],
          extraDomainSuffixes: [' early.example ', 'early.example', ''],
          target: { type: 'node', nodeId: pinned.id },
        }),
        scenario('disabled', { enabled: false, ruleSetUrls: ['https://example.com/disabled.srs'] }),
      ],
    }));
    const route = config.route as { rules: object[]; rule_set: Array<{ tag: string }> };
    const [sharedTag, chinaTag] = route.rule_set.map(({ tag }) => tag);
    expect(route.rule_set).toEqual([ [sharedTag, shared], [chinaTag, china] ].map(([tag, url]) => ({
      tag, url: mirror + url, type: 'remote', format: 'binary', download_detour: 'proxy', update_interval: '1d',
    })));
    expect(route.rules).toEqual([
      { action: 'sniff' },
      { protocol: 'dns', action: 'hijack-dns' },
      { port: 53, action: 'hijack-dns' },
      { protocol: 'stun', action: 'reject' },
      { network: 'udp', port: [3478, 5349, 19302], action: 'reject' },
      { domain: ['custom.example'], action: 'route', outbound: 'direct' },
      { domain: ['localhost'], domain_suffix: ['.localhost', '.local', '.lan', '.home.arpa'],
        action: 'route', outbound: 'direct' },
      { ip_is_private: true, action: 'route', outbound: 'direct' },
      { rule_set: [sharedTag], action: 'reject' },
      { rule_set: [sharedTag], ...modernQuic },
      { rule_set: [sharedTag], action: 'route', outbound: 'node-1' },
      { domain_suffix: ['early.example'], ...modernQuic },
      { domain_suffix: ['early.example'], action: 'route', outbound: 'node-1' },
      { rule_set: [sharedTag], action: 'route', outbound: 'direct' },
      { domain_suffix: ['later.example'], action: 'route', outbound: 'direct' },
      { domain_suffix: GOOGLE_PROXY_DOMAINS, ...modernQuic },
      googleRoute,
      fallbackRoute,
      { rule_set: [chinaTag, sharedTag], action: 'route', outbound: 'direct' },
      modernQuic,
    ]);
    expect(config.experimental).toHaveProperty('cache_file', { enabled: true, path: 'runtime/cache.db' });
    const reordered = buildSingBoxConfig(configOptions({ ruleSetMirrorPrefix: mirror }, {
      scenarios: [scenario('reordered', { ruleSetUrls: [china, shared] })],
    }));
    expect(reordered.route).toHaveProperty('rule_set.1.tag', sharedTag);
  });

  it.each(['direct', 'global'] as const)('omits scenario routes and outbounds in %s mode', (routingMode) => {
    const config = buildSingBoxConfig(configOptions({ routingMode }, {
      schema: 'modern', nodes: [pinned], cacheFilePath: 'cache.db',
      scenarios: [scenario('ignored', { ruleSetUrls: ['https://example.com/ignored.srs'], target: { type: 'node', nodeId: pinned.id } })],
    }));
    expect(config.outbounds).toMatchObject([{ tag: 'proxy' }, { tag: 'direct' }]);
    expect(config.route).not.toHaveProperty('rule_set');
    expect(config.experimental).toHaveProperty('cache_file', { enabled: true, path: 'cache.db' });
  });
});

describe('buildProbeBatchConfig', () => {
  it('uses the same protocol options as the live config and prefers IPv4 for probe DNS', () => {
    const options = allProtocolOptions();
    const { config } = buildProbeBatchConfig({
      nodes: options.nodes, startPort: 25000, schema: 'modern',
      hysteria2DefaultUpMbps: options.settings.hysteria2DefaultUpMbps,
      hysteria2DefaultDownMbps: options.settings.hysteria2DefaultDownMbps,
    });
    const live = buildSingBoxConfig(options);
    expect(config.dns).toMatchObject({ strategy: 'prefer_ipv4' });
    const outbounds = config.outbounds as Array<Record<string, unknown>>;
    const liveOutbounds = (live.outbounds as Array<Record<string, unknown>>).filter(({ type }) => type !== 'direct');
    expect(outbounds.map(({ type }) => type)).toEqual(['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2', 'tuic', 'socks', 'http']);
    expect(config.endpoints).toMatchObject([{ type: 'wireguard' }]);
    expect(outbounds.map(({ tag, ...outbound }) => outbound))
      .toEqual(liveOutbounds.map(({ tag, ...outbound }) => outbound));
    expect(outbounds[4]).toMatchObject({ up_mbps: 100, down_mbps: 100 });
  });

  it('sets up loopback listeners with one outbound per entry, including repeated node IDs', () => {
    const { config, portMap } = buildProbeBatchConfig({
      nodes: [proxy, { ...wireguard, id: proxy.id }], startPort: 25000, logLevel: 'error',
    });
    expect(portMap).toEqual([
      { nodeId: proxy.id, port: 25000, tag: 'probe-node-1' },
      { nodeId: proxy.id, port: 25001, tag: 'probe-node-2' },
    ]);
    expect(config).toMatchObject({
      log: { level: 'error' },
      inbounds: [
        { type: 'mixed', tag: 'probe-in-1', listen: '127.0.0.1', listen_port: 25000 },
        { type: 'mixed', tag: 'probe-in-2', listen: '127.0.0.1', listen_port: 25001 },
      ],
      outbounds: [
        { type: 'vless', tag: 'probe-node-1' },
        { type: 'wireguard', tag: 'probe-node-2' },
        { type: 'block', tag: 'probe-block' },
      ],
      route: {
        final: 'probe-block',
        rules: [
          { inbound: 'probe-in-1', action: 'route', outbound: 'probe-node-1' },
          { inbound: 'probe-in-2', action: 'route', outbound: 'probe-node-2' },
        ],
      },
    });
    expect(config).not.toHaveProperty('experimental');
  });

  it('routes to a modern WireGuard endpoint and rejects unmatched traffic', () => {
    const { config } = buildProbeBatchConfig({ nodes: [wireguard], startPort: 65535, schema: 'modern' });
    expect(config).toMatchObject({
      outbounds: [],
      endpoints: [{ type: 'wireguard', tag: 'probe-node-1' }],
      dns: { servers: [{ type: 'local', tag: 'dns-local' }] },
      route: {
        default_domain_resolver: 'dns-local',
        rules: [
          { inbound: 'probe-in-1', action: 'route', outbound: 'probe-node-1' },
          { inbound: ['probe-in-1'], invert: true, action: 'reject' },
        ],
      },
    });
  });

  it('validates the port range and leaves an empty batch with zero listeners', () => {
    expect(() => buildProbeBatchConfig({ nodes: [proxy], startPort: 0 })).toThrow(RangeError);
    expect(() => buildProbeBatchConfig({ nodes: [proxy], startPort: 12.3 })).toThrow(RangeError);
    expect(() => buildProbeBatchConfig({ nodes: [proxy, wireguard], startPort: 65535 })).toThrow(RangeError);
    const result = buildProbeBatchConfig({ nodes: [], startPort: 25000 });
    expect(result.portMap).toEqual([]);
    expect(result.config.inbounds).toEqual([]);
  });

  it('exposes the compiler API through the adapter', () => {
    const adapter = new SingBoxAdapter();
    expect(adapter.buildConfig).toBe(buildSingBoxConfig);
    expect(adapter.buildOutbound).toBe(buildOutboundFromNode);
    expect(adapter.buildProbeBatchConfig).toBe(buildProbeBatchConfig);
  });

  it('isolates unsupported nodes in buildProbeBatchConfig without failing healthy peers', () => {
    const unsupportedVless: ProxyNode = { ...proxy, id: 'bad-vless', encryption: 'mlkem768x25519plus' };
    const result = buildProbeBatchConfig({ nodes: [unsupportedVless, proxy], startPort: 26000, schema: 'modern' });
    expect(result.portMap).toHaveLength(1);
    expect(result.portMap[0].nodeId).toBe(proxy.id);
    expect(result.skipped).toEqual([{ nodeId: 'bad-vless', error: expect.stringMatching(/VLESS encryption/i) }]);
  });
});

describe('v0.1.6 security and compatibility regressions', () => {
  it('sanitizes polluted geosite-cn/geoip-cn entries from adRuleSetUrls and never blocks China traffic', async () => {
    const { defaultAdRuleSetUrls } = await import('../defaults.js');
    const defaults = defaultAdRuleSetUrls('sagernet');
    expect(defaults.every((url) => !url.includes('geosite-cn') && !url.includes('geoip-cn'))).toBe(true);

    const polluted = {
      ...createInitialState(),
      settings: {
        ...createDefaultSettings(),
        blockAds: true,
        bypassChina: true,
        adRuleSetUrls: [
          'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs',
          'https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs',
          'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-category-ads-all.srs',
          'https://raw.githubusercontent.com/privacy-protection-tools/anti-ad.github.io/master/docs/anti-ad-sing-box.srs',
        ],
      },
    };
    const healed = normalizePersistedState(polluted);
    expect(healed.settings.adRuleSetUrls).toEqual([
      'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-category-ads-all.srs',
      'https://raw.githubusercontent.com/privacy-protection-tools/anti-ad.github.io/master/docs/anti-ad-sing-box.srs',
    ]);
    const config = buildSingBoxConfig({
      node: proxy, settings: healed.settings, rules: [], clashApiSecret: 'secret', schema: 'modern',
    }) as { route: { rules: Array<Record<string, unknown>>; rule_set: Array<{ tag: string; url: string }> } };
    const cnTags = new Set(config.route.rule_set.filter((item) => item.url.includes('-cn.srs')).map((item) => item.tag));
    const rejectRules = config.route.rules.filter((rule) => rule.action === 'reject');
    for (const rule of rejectRules) {
      const tags = (rule.rule_set as string[] | undefined) ?? [];
      expect(tags.some((tag) => cnTags.has(tag))).toBe(false);
    }
  });

  it('compiles TLS certificate_public_key_sha256 and Hysteria2 gecko obfs only on modern cores and isolates them on 1.11', () => {
    const pin = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const pinnedNode: ProxyNode = { ...proxy, id: 'pinned', tls: { enabled: true, insecure: true, certificatePublicKeySha256: [pin] } };
    expect(buildOutboundFromNode(pinnedNode, 'proxy', undefined, 'modern')).toMatchObject({
      tls: { enabled: true, insecure: true, certificate_public_key_sha256: [pin] },
    });
    expect(() => buildOutboundFromNode(pinnedNode, 'proxy', undefined, '1.11')).toThrow(/certificate_public_key_sha256/);

    const geckoHy2: ProxyNode = {
      id: 'gecko', name: 'Gecko', protocol: 'hysteria2', server: '192.0.2.5', port: 443,
      groupId: 'manual', password: 'pw', obfs: 'gecko', obfsPassword: 'sec', createdAt: 1, updatedAt: 1,
    };
    expect(buildOutboundFromNode(geckoHy2, 'proxy', undefined, 'modern')).toMatchObject({
      obfs: { type: 'gecko', password: 'sec' },
    });
    expect(() => buildOutboundFromNode(geckoHy2, 'proxy', undefined, '1.11')).toThrow(/gecko/i);

    // Secondary Gecko node must not break a healthy 1.11 config (e.g. Android libbox 1.11.15).
    const legacyConfig = buildSingBoxConfig({
      node: proxy,
      nodes: [proxy, geckoHy2],
      settings: createDefaultSettings(),
      rules: [],
      scenarios: [{
        id: 'ai', presetKey: 'ai', name: 'AI', enabled: true, priority: 1,
        ruleSetUrls: [], extraDomainSuffixes: ['openai.com'],
        target: { type: 'node', nodeId: 'gecko' },
      }],
      clashApiSecret: 'secret',
      schema: '1.11',
    }) as { outbounds: Array<{ type: string; tag: string }> };
    expect(legacyConfig.outbounds.some((item) => item.type === 'hysteria2')).toBe(false);
  });

  it('upgrades bare IP remote DNS to TCP when using an HTTP outbound and preserves explicit WS early data', () => {
    const httpNode: ProxyNode = {
      id: 'http-1', name: 'HTTP', protocol: 'http', server: '192.0.2.9', port: 8080,
      groupId: 'manual', createdAt: 1, updatedAt: 1,
    };
    const modernConfig = buildSingBoxConfig({
      node: httpNode,
      settings: { ...createDefaultSettings(), dnsRemote: '1.1.1.1' },
      rules: [],
      clashApiSecret: 'secret',
      schema: 'modern',
    }) as { dns: { servers: Array<Record<string, unknown>> } };
    expect(modernConfig.dns.servers[0]).toMatchObject({ type: 'tcp', tag: 'dns-remote', server: '1.1.1.1', detour: 'proxy' });

    const legacyConfig = buildSingBoxConfig({
      node: httpNode,
      settings: { ...createDefaultSettings(), dnsRemote: '1.1.1.1' },
      rules: [],
      clashApiSecret: 'secret',
      schema: '1.11',
    }) as { dns: { servers: Array<Record<string, unknown>> } };
    expect(legacyConfig.dns.servers[0]).toMatchObject({ address: 'tcp://1.1.1.1', tag: 'dns-remote', detour: 'proxy' });

    expect(() => buildSingBoxConfig({
      node: httpNode,
      settings: { ...createDefaultSettings(), dnsRemote: 'quic://dns.adguard.com' },
      rules: [],
      clashApiSecret: 'secret',
      schema: 'modern',
    })).toThrow(/HTTP proxy outbound cannot carry QUIC DNS/i);

    const wsNode: ProxyNode = {
      ...proxy,
      transport: { type: 'ws', path: '/ws', maxEarlyData: 2048, earlyDataHeaderName: 'X-Early-Data' },
    };
    expect(buildOutboundFromNode(wsNode, 'proxy', undefined, 'modern')).toMatchObject({
      transport: { type: 'ws', path: '/ws', max_early_data: 2048, early_data_header_name: 'X-Early-Data' },
    });
  });
});

describe.each(['1.11', 'modern'] as const)('Google Play protection, split-DNS parity and blockQuic (%s)', (schema) => {
  const quic = schema === 'modern' ? modernQuic : legacyQuic;
  const reject = schema === 'modern' ? { action: 'reject' } : { action: 'route', outbound: 'block' };

  it('protects Google Play .cn and verification domains ahead of China direct rules by default', () => {
    expect(GOOGLE_PROXY_DOMAINS).toEqual(expect.arrayContaining([
      'googleapis.cn', 'gstatic.cn', 'xn--ngstr-lra8j.com', 'dl.google.com', 'gvt1.com', 'play.google.com',
    ]));
    const config = buildSingBoxConfig(configOptions({
      bypassChina: true, tunEnabled: true,
    }, { schema, platform: 'android', node: hysteria2 }));
    const route = config.route as { rules: Array<Record<string, unknown>> };
    const dns = config.dns as { rules: Array<Record<string, unknown>> };

    const googleRouteIndex = route.rules.findIndex((item) => item.domain_suffix === GOOGLE_PROXY_DOMAINS && !('protocol' in item));
    const googleQuicIndex = route.rules.findIndex((item) => item.domain_suffix === GOOGLE_PROXY_DOMAINS && item.protocol === 'quic');
    const chinaRouteIndex = route.rules.findIndex((item) => item.domain_suffix === CHINA_DIRECT_FALLBACK_DOMAINS);
    expect(googleQuicIndex).toBeGreaterThan(-1);
    expect(googleRouteIndex).toBe(googleQuicIndex + 1);
    expect(googleRouteIndex).toBeLessThan(chinaRouteIndex);
    expect(route.rules[chinaRouteIndex]).toEqual(fallbackRoute);
    expect(route.rules[route.rules.length - 1]).toEqual(quic);
    expect(route.rules.some((item) => item.domain_suffix === CHINA_DIRECT_FALLBACK_DOMAINS && item.protocol === 'quic')).toBe(false);

    const googleDnsIndex = dns.rules.findIndex((item) => item.domain_suffix === GOOGLE_PROXY_DOMAINS);
    const chinaDnsIndex = dns.rules.findIndex((item) => item.domain_suffix === CHINA_DIRECT_FALLBACK_DOMAINS);
    expect(googleDnsIndex).toBeGreaterThan(-1);
    expect(googleDnsIndex).toBeLessThan(chinaDnsIndex);
    expect(dns.rules[chinaDnsIndex]).toEqual(fallbackDns);
    expect(dns.rules[googleDnsIndex]).toEqual(googleDns);
  });

  it('aligns Google Play domains with an enabled google scenario target and excludes geoip sets from DNS', () => {
    const dedicated: ProxyNode = { ...proxy, id: 'google-node', server: 'google-exit.example.com' };
    const defaults = createDefaultScenarioRules();
    const telegramScenario: ScenarioRule = {
      ...defaults.find(({ presetKey }) => presetKey === 'telegram')!,
      enabled: true,
      target: { type: 'proxy' },
    };
    const googleNodeScenario: ScenarioRule = {
      ...defaults.find(({ presetKey }) => presetKey === 'google')!,
      enabled: true,
      target: { type: 'node', nodeId: dedicated.id },
    };
    const proxied = buildSingBoxConfig(configOptions({ bypassChina: true }, {
      schema, nodes: [proxy, dedicated], scenarios: [telegramScenario, googleNodeScenario],
    }));
    const proxiedRoute = proxied.route as { rules: Array<Record<string, unknown>>; rule_set: Array<{ tag: string; url: string }> };
    const proxiedDns = proxied.dns as { rules: Array<Record<string, unknown>> };
    const telegramGeoipTag = proxiedRoute.rule_set.find(({ url }) => url.includes('geoip-telegram'))!.tag;
    const telegramGeositeTag = proxiedRoute.rule_set.find(({ url }) => url.includes('geosite-telegram'))!.tag;

    expect(proxiedRoute.rules).toContainEqual({ domain_suffix: GOOGLE_PROXY_DOMAINS, action: 'route', outbound: 'node-2' });
    expect(proxiedDns.rules).toContainEqual({ rule_set: [telegramGeositeTag], action: 'route', server: 'dns-remote' });
    expect(proxiedDns.rules.some((item) => Array.isArray(item.rule_set) && item.rule_set.includes(telegramGeoipTag))).toBe(false);

    const directGoogle = buildSingBoxConfig(configOptions({ bypassChina: true }, {
      schema, scenarios: [{ ...googleNodeScenario, target: { type: 'direct' } }],
    }));
    expect((directGoogle.route as { rules: object[] }).rules).toContainEqual({
      domain_suffix: GOOGLE_PROXY_DOMAINS, action: 'route', outbound: 'direct',
    });
    expect((directGoogle.route as { rules: Array<Record<string, unknown>> }).rules.some(
      (item) => item.domain_suffix === GOOGLE_PROXY_DOMAINS && item.protocol === 'quic',
    )).toBe(false);
    expect((directGoogle.dns as { rules: object[] }).rules).toContainEqual({
      domain_suffix: GOOGLE_PROXY_DOMAINS, action: 'route', server: 'dns-direct',
    });

    const blockedGoogle = buildSingBoxConfig(configOptions({ bypassChina: true }, {
      schema, scenarios: [{ ...googleNodeScenario, target: { type: 'block' } }],
    }));
    expect((blockedGoogle.route as { rules: object[] }).rules).toContainEqual({
      domain_suffix: GOOGLE_PROXY_DOMAINS, ...reject,
    });
    expect((blockedGoogle.dns as { rules: Array<Record<string, unknown>> }).rules.some(
      (item) => item.domain_suffix === GOOGLE_PROXY_DOMAINS,
    )).toBe(false);
  });

  it('respects custom direct rules without QUIC rejection and omits all QUIC blocks when blockQuic is false', () => {
    const customDirect = buildSingBoxConfig(configOptions({ bypassChina: true, blockQuic: true }, {
      schema,
      rules: [
        rule('dl-direct', { matchType: 'domain', values: ['dl.google.com'], action: 'direct', priority: 1 }),
        rule('cn-proxy', { matchType: 'domain_suffix', values: ['custom.cn'], action: 'proxy', priority: 2 }),
      ],
    }));
    const directRoute = (customDirect.route as { rules: Array<Record<string, unknown>> }).rules;
    const directDns = (customDirect.dns as { rules: Array<Record<string, unknown>> }).rules;
    expect(directRoute.some((item) => Array.isArray(item.domain) && item.domain[0] === 'dl.google.com' && item.protocol === 'quic')).toBe(false);
    expect(directRoute).toContainEqual({ domain_suffix: ['custom.cn'], ...quic });
    expect(directDns.slice(-5, -2)).toEqual([
      { domain: ['dl.google.com'], action: 'route', server: 'dns-direct' },
      { domain_suffix: ['custom.cn'], action: 'route', server: 'dns-remote' },
      googleDns,
    ]);

    const unblocked = buildSingBoxConfig(configOptions({ bypassChina: true, blockQuic: false }, {
      schema,
      rules: [rule('cn-proxy', { matchType: 'domain_suffix', values: ['custom.cn'], action: 'proxy' })],
      scenarios: [scenario('youtube', { presetKey: 'youtube', extraDomainSuffixes: ['googlevideo.com'] })],
    }));
    expect((unblocked.route as { rules: Array<Record<string, unknown>> }).rules.some((item) => item.protocol === 'quic')).toBe(false);
  });
});
