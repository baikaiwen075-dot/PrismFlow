import type {
  CoreEngineAdapter, ProbeBatchConfigOptions, ProbeBatchConfigResult, ProbePoolConfigOptions, ProbePoolConfigResult,
  ProxyNode, RouteTarget, RoutingMode, RoutingRule, SingBoxConfigOptions,
} from '../types.js';
import { CHINA_DIRECT_FALLBACK_DOMAINS, GOOGLE_PROXY_DOMAINS } from '../defaults.js';
import { applyRuleSetMirror, geoRuleSetKey, isValidRuleSetUrl, resolveRuleSetSourceUrl } from '../utils/semver.js';
import { buildDnsConfig, buildProbeDirectDnsServer, directDnsResolver, LAN_DOMAINS } from './dns.js';
import { buildOutboundFromNode, buildWireGuardEndpoint, isUsableSecondaryNode } from './outbound.js';

export { buildOutboundFromNode } from './outbound.js';

const LOOPBACK = '127.0.0.1';
const TUN_TAG = 'tun-in';
const CHINA_GEOSITE_URL = 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs';
const CHINA_RULE_SETS = [
  CHINA_GEOSITE_URL,
  'https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs',
];
const AD_RULE_SETS = [
  'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-category-ads-all.srs',
];

function routeTo(outbound: string): { action: 'route'; outbound: string } {
  return { action: 'route', outbound };
}

function block(modern: boolean): Record<string, unknown> {
  return modern ? { action: 'reject' } : routeTo('block');
}

function mixedInbound(tag: string, port: number, listen = LOOPBACK): Record<string, unknown> {
  return { type: 'mixed', tag, listen, listen_port: port };
}

function isPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function compileRuleMatch(
  rule: RoutingRule,
  platform: SingBoxConfigOptions['platform'],
): Record<string, unknown> | undefined {
  const values = [...new Set(rule.values.map((value) => value.trim()).filter(Boolean))];
  if (!values.length) return undefined;
  if (rule.matchType === 'port') {
    const ports = values.filter((value) => /^\d+$/.test(value)).map(Number).filter(isPort);
    const ranges = values.flatMap((value) => {
      const match = /^(\d+)\s*[-:]\s*(\d+)$/.exec(value);
      if (!match) return [];
      const start = Number(match[1]);
      const end = Number(match[2]);
      return isPort(start) && isPort(end) && start <= end ? [`${start}:${end}`] : [];
    });
    if (!ports.length && !ranges.length) return undefined;
    return { ...(ports.length ? { port: ports } : {}), ...(ranges.length ? { port_range: ranges } : {}) };
  }
  const field = rule.matchType === 'process_name' && platform === 'android' ? 'package_name' : rule.matchType;
  return { [field]: values };
}

function createRouteTargets(
  options: SingBoxConfigOptions,
  outbounds: Array<Record<string, unknown>>,
  endpoints: Array<Record<string, unknown>>,
) {
  const { node, settings, nodes = [], groups, schema } = options;
  const hotSwitch = options.hotSwitch === true;
  const modern = schema === 'modern';
  function addNode(candidate: ProxyNode, tag: string) {
    if (candidate.protocol === 'wireguard' && (modern || candidate.persistentKeepaliveInterval)) {
      endpoints.push(buildWireGuardEndpoint(candidate, tag));
    } else {
      const outbound = buildOutboundFromNode(candidate, tag, {
        hysteria2DefaultUpMbps: settings.hysteria2DefaultUpMbps,
        hysteria2DefaultDownMbps: settings.hysteria2DefaultDownMbps,
      }, schema);
      if (!outbound) throw new Error('Unsupported proxy protocol');
      outbounds.push(outbound);
    }
  }
  const activeTag = hotSwitch ? proxyOutboundTag(node.id) : 'proxy';
  addNode(node, activeTag);
  const candidates = new Map<string, { node: ProxyNode; index: number }>();
  nodes.forEach((candidate, index) => {
    if (typeof candidate?.id === 'string' && candidate.id && !candidates.has(candidate.id)) {
      candidates.set(candidate.id, { node: candidate.id === node.id ? node : candidate, index });
    }
  });
  if (!candidates.has(node.id)) candidates.set(node.id, { node, index: nodes.length });
  const compiled = new Map<string, string | undefined>([[node.id, activeTag]]);
  const groupTags = new Map<string, string>();
  const usedGroupTags = new Set<string>();
  const groupIds = groups && new Set(groups.map((group) => group?.id));

  function nodeTag(id: string): string | undefined {
    if (!compiled.has(id)) {
      const candidate = candidates.get(id);
      let tag: string | undefined;
      if (candidate) {
        try {
          if (isUsableSecondaryNode(candidate.node, schema)) {
            const outboundTag = hotSwitch ? proxyOutboundTag(id) : `node-${candidate.index + 1}`;
            addNode(candidate.node, outboundTag);
            tag = outboundTag;
          }
        } catch {
          // An unusable secondary node should not prevent the active node from starting.
        }
      }
      compiled.set(id, tag);
    }
    return compiled.get(id);
  }

  function groupTag(id: string, strategy?: 'urltest' | 'first'): string | undefined {
    if (groupIds && !groupIds.has(id)) return undefined;
    const existing = groupTags.get(id);
    if (strategy !== 'first' && existing) return existing;
    const members: string[] = [];
    for (const [candidateId, candidate] of candidates) {
      if (candidate.node.groupId !== id) continue;
      const tag = nodeTag(candidateId);
      if (!tag) continue;
      if (strategy === 'first') return tag;
      members.push(tag);
    }
    if (members.length < 2) return members[0];
    const base = `group-${id.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80)}`;
    let tag = base;
    for (let suffix = 2; usedGroupTags.has(tag); suffix++) tag = `${base}-${suffix}`;
    outbounds.push({
      type: 'urltest', tag, outbounds: members, url: settings.delayTestUrl,
      interval: settings.ruleSetUrlTestInterval || '3m', tolerance: 50,
    });
    groupTags.set(id, tag);
    usedGroupTags.add(tag);
    return tag;
  }

  function scenarioAction(target: RouteTarget): Record<string, unknown> {
    switch (target.type) {
      case 'block': return block(modern);
      case 'node': return routeTo(nodeTag(target.nodeId) ?? 'proxy');
      case 'group': return routeTo(groupTag(target.groupId, target.strategy) ?? 'proxy');
      default: return routeTo(target.type);
    }
  }

  function addSelector() {
    // Build routes first so this includes exactly the targets used by enabled rules,
    // including resolved groups and "first" strategies. Never start idle WG peers.
    const referencedIds = new Set(compiled.keys());
    const trimmed = settings.dnsRemote.trim();
    const rawUdpDns = trimmed !== 'local' && (!trimmed.includes('://') || trimmed.toLowerCase().startsWith('udp://'));
    const selectorMembers = [activeTag];
    for (const sameGroup of [true, false]) {
      for (const [id, { node: candidate }] of candidates) {
        if (selectorMembers.length >= 256) break;
        if (id === node.id || (candidate.groupId === node.groupId) !== sameGroup) continue;
        if (candidate.protocol === 'wireguard' && !referencedIds.has(id)) continue;
        if (candidate.protocol === 'http' && rawUdpDns) continue;
        const tag = nodeTag(id);
        if (tag) selectorMembers.push(tag);
      }
    }
    outbounds.unshift({ type: 'selector', tag: 'proxy', outbounds: selectorMembers, default: activeTag });
  }

  return { nodeTag, groupTag, scenarioAction, addSelector };
}

function fnv1a64(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const character of value) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0)!)) * 0x100000001b3n);
  }
  return hash.toString(16);
}

function ruleSetTag(url: string): string {
  // Cache entries are keyed by tag, so keep it tied to the URL across config changes.
  return `srs-${fnv1a64(url)}`;
}

export function proxyOutboundTag(nodeId: string): string {
  return `node-${fnv1a64(nodeId)}`;
}

export function extractHotSwitchMeta(configJson: string): { selectorTags: Set<string>; modes: Set<RoutingMode> } {
  const selectorTags = new Set<string>();
  const modes = new Set<RoutingMode>();
  let config: {
    outbounds?: { type?: unknown; tag?: unknown; outbounds?: unknown }[];
    experimental?: { clash_api?: { default_mode?: unknown } };
    route?: { rules?: { clash_mode?: unknown }[] };
  } | null;
  try {
    config = JSON.parse(configJson);
  } catch {
    return { selectorTags, modes };
  }
  if (Array.isArray(config?.outbounds)) {
    const selector = config.outbounds.find((item) => item?.type === 'selector' && item.tag === 'proxy');
    if (Array.isArray(selector?.outbounds)) {
      for (const tag of selector.outbounds) if (typeof tag === 'string') selectorTags.add(tag);
    }
  }
  const defaultMode = config?.experimental?.clash_api?.default_mode;
  const rules = config?.route?.rules;
  if (defaultMode === 'Direct') {
    modes.add('direct');
  } else if ((defaultMode === 'Rule' || defaultMode === 'Global') && Array.isArray(rules) &&
             rules.some((rule) => rule?.clash_mode === 'Direct') && rules.some((rule) => rule?.clash_mode === 'Global')) {
    if (defaultMode === 'Rule') modes.add('rule');
    modes.add('global');
    modes.add('direct');
  }
  return { selectorTags, modes };
}

function buildRouting(
  { settings, rules, scenarios = [], platform, schema, hotSwitch, bypassProcessPaths }: SingBoxConfigOptions,
  targets: ReturnType<typeof createRouteTargets>,
) {
  const modern = schema === 'modern';
  const hijackDns = modern ? { action: 'hijack-dns' } : routeTo('dns-out');
  const routeRules: Array<Record<string, unknown>> = [{ action: 'sniff' }];
  if (platform === 'windows' && settings.tunEnabled && bypassProcessPaths?.length) {
    const paths = [...new Set(bypassProcessPaths.map((path) => path.trim()).filter(Boolean))];
    if (paths.length) routeRules.unshift({ process_path: paths, ...routeTo('direct') });
  }
  if (settings.tunEnabled) routeRules.push({ protocol: 'dns', ...hijackDns });
  routeRules.push({ port: 53, ...hijackDns });
  const switchModes = hotSwitch === true && settings.routingMode !== 'direct';
  if (switchModes) routeRules.push({ clash_mode: 'Direct', ...routeTo('direct') });
  if (settings.routingMode !== 'direct' && settings.blockWebRtcStun !== false) {
    routeRules.push(
      { protocol: 'stun', ...block(modern) },
      { network: 'udp', port: [3478, 5349, 19302], ...block(modern) },
    );
  }
  const shouldBlockQuic = settings.routingMode !== 'direct' && settings.blockQuic !== false;
  function addLanBypass() {
    if (settings.bypassLan && settings.routingMode !== 'direct') {
      routeRules.push({ ...LAN_DOMAINS, ...routeTo('direct') }, { ip_is_private: true, ...routeTo('direct') });
    }
  }
  if (switchModes) {
    addLanBypass();
    if (shouldBlockQuic) routeRules.push({ clash_mode: 'Global', protocol: 'quic', ...block(modern) });
    routeRules.push({ clash_mode: 'Global', ...routeTo('proxy') });
  }
  const splitDnsRules: Array<Record<string, unknown>> = [];
  const isGeosite = (source: URL) => geoRuleSetKey(source.pathname)?.startsWith('geosite-') === true;
  function addRoute(match: Record<string, unknown>, action: Record<string, unknown>, type: RouteTarget['type']) {
    // First match wins. Only reject inner QUIC immediately before a proxied route.
    if (shouldBlockQuic && type !== 'direct' && type !== 'block') {
      routeRules.push({ ...match, protocol: 'quic', ...block(modern) });
    }
    routeRules.push({ ...match, ...action });
    if (settings.bypassChina && type !== 'block' &&
        ('domain' in match || 'domain_suffix' in match || 'domain_keyword' in match)) {
      splitDnsRules.push({ ...match, action: 'route', server: type === 'direct' ? 'dns-direct' : 'dns-remote' });
    }
  }
  let chinaDnsTags: string[] = [];
  const ruleSets = new Map<string, Record<string, unknown> & { tag: string }>();
  function tagsFor(urls: unknown, match?: (source: URL) => boolean): string[] {
    const tags = new Set<string>();
    if (!Array.isArray(urls)) return [];
    for (const input of urls) {
      if (!isValidRuleSetUrl(input)) continue;
      const source = new URL(input);
      if (match && !match(source)) continue;
      const url = applyRuleSetMirror(resolveRuleSetSourceUrl(source.href, settings.ruleSetSource), settings.ruleSetMirrorPrefix);
      let entry = ruleSets.get(url);
      if (!entry) {
        entry = {
          type: 'remote', format: 'binary', tag: url === CHINA_GEOSITE_URL ? 'china-geosite' : ruleSetTag(url), url,
          download_detour: 'proxy', update_interval: settings.ruleSetUpdateInterval ?? '1d',
        };
        ruleSets.set(url, entry);
      }
      tags.add(entry.tag);
    }
    return [...tags];
  }
  function addPreset(urls: string[], action: Record<string, unknown>) {
    const tags = tagsFor(urls);
    if (tags.length) routeRules.push({ rule_set: tags, ...action });
  }
  if (settings.routingMode === 'rule') {
    const enabledRules = rules.filter((rule) => rule.enabled).sort((a, b) => a.priority - b.priority);
    for (const rule of enabledRules) {
      const match = compileRuleMatch(rule, platform);
      if (!match) continue;
      if (rule.action === 'proxy') {
        const nodeTag = rule.targetNodeId ? targets.nodeTag(rule.targetNodeId) : undefined;
        const outbound = nodeTag ?? (rule.targetGroupId ? targets.groupTag(rule.targetGroupId) : undefined) ?? 'proxy';
        addRoute(match, routeTo(outbound), rule.action);
      } else {
        addRoute(match, rule.action === 'block' ? block(modern) : routeTo('direct'), rule.action);
      }
    }
  }
  if (!switchModes) addLanBypass();
  if (settings.routingMode === 'rule') {
    if (settings.blockAds) addPreset(settings.adRuleSetUrls ?? AD_RULE_SETS, block(modern));
    const enabledScenarios = scenarios.filter((item) => item.enabled).sort((a, b) => a.priority - b.priority);
    for (const scenario of enabledScenarios) {
      const tags = tagsFor(scenario.ruleSetUrls);
      const domains = [...new Set(scenario.extraDomainSuffixes?.map((domain) => domain.trim()).filter(Boolean))];
      if (!tags.length && !domains.length) continue;
      const action = targets.scenarioAction(scenario.target);
      const { type } = scenario.target;
      if (tags.length) addRoute({ rule_set: tags }, action, type);
      if (settings.bypassChina && type !== 'block') {
        // A scenario can mix geosite and geoip sets. Only domain sets can match a DNS question.
        const scenarioDnsTags = tagsFor(scenario.ruleSetUrls, isGeosite);
        const server = type === 'direct' ? 'dns-direct' : 'dns-remote';
        if (scenarioDnsTags.length) splitDnsRules.push({ rule_set: scenarioDnsTags, action: 'route', server });
      }
      if (domains.length) addRoute({ domain_suffix: domains }, action, type);
    }
    if (settings.bypassChina) {
      // Keep Play downloads on the same exit as Google services, even for .cn mirrors.
      const googleScenario = enabledScenarios.find((item) => item.presetKey === 'google');
      const googleAction = googleScenario ? targets.scenarioAction(googleScenario.target) : routeTo('proxy');
      addRoute({ domain_suffix: GOOGLE_PROXY_DOMAINS }, googleAction, googleScenario?.target.type ?? 'proxy');
      routeRules.push({ domain_suffix: CHINA_DIRECT_FALLBACK_DOMAINS, ...routeTo('direct') });
      const urls = settings.chinaRuleSetUrls ?? CHINA_RULE_SETS;
      const domainTags = tagsFor(urls, isGeosite);
      const otherTags = tagsFor(urls, (source) => !isGeosite(source));
      for (const tags of [domainTags, otherTags]) {
        if (tags.length) routeRules.push({ rule_set: tags, ...routeTo('direct') });
      }
      chinaDnsTags = tagsFor(urls, (source) => geoRuleSetKey(source.pathname) === 'geosite-cn');
    }
  }
  if (shouldBlockQuic) routeRules.push({ protocol: 'quic', ...block(modern) });
  // Windows mixed-only connections also need interface changes to refresh long-lived sockets.
  const autoDetect = platform === 'windows' || (settings.tunEnabled && platform !== 'android');
  const route = {
    rules: routeRules,
    final: settings.routingMode === 'direct' ? 'direct' : 'proxy',
    ...(ruleSets.size ? { rule_set: [...ruleSets.values()] } : {}),
    ...(autoDetect ? { auto_detect_interface: true } : {}),
    ...(modern ? { default_domain_resolver: directDnsResolver(settings.ipv6Enabled === true) } : {}),
  };
  return { route, chinaDnsTags, splitDnsRules };
}

/** Defaults to the 1.11 schema. Select modern for 1.13+ cores. */
export function buildSingBoxConfig(options: SingBoxConfigOptions): Record<string, unknown> {
  const { settings, clashApiSecret, platform, schema, cacheFilePath } = options;
  const modern = schema === 'modern';
  const inbounds = [mixedInbound('mixed-in', settings.mixedPort, settings.allowLan ? '0.0.0.0' : LOOPBACK)];
  if (settings.tunEnabled) {
    const { mode, packages } = settings.perAppProxy;
    const ipv6Enabled = settings.ipv6Enabled === true;
    inbounds.push({
      type: 'tun',
      tag: TUN_TAG,
      address: ipv6Enabled ? ['172.19.0.1/30', 'fdfe:dcba:9876::1/126'] : ['172.19.0.1/30'],
      mtu: platform === 'android' ? settings.androidTunMtu ?? 1400 : settings.tunMtu,
      stack: settings.tunStack,
      auto_route: true,
      ...(platform === 'android'
        ? { ...(mode !== 'all' && packages.length ? { [`${mode}_package`]: [...new Set(packages)] } : {}) }
        : { strict_route: true }),
    });
  }
  const outbounds: Array<Record<string, unknown>> = [];
  const endpoints: Array<Record<string, unknown>> = [];
  const targets = createRouteTargets(options, outbounds, endpoints);
  outbounds.push({ type: 'direct', tag: 'direct' });
  if (!modern) outbounds.push({ type: 'block', tag: 'block' }, { type: 'dns', tag: 'dns-out' });
  const { routingMode } = settings;
  const { route, chinaDnsTags, splitDnsRules } = buildRouting(options, targets);
  if (options.hotSwitch === true) targets.addSelector();
  return {
    log: { level: options.logLevel ?? 'warn', timestamp: true },
    dns: buildDnsConfig(options, chinaDnsTags, splitDnsRules),
    inbounds,
    outbounds,
    ...(endpoints.length ? { endpoints } : {}),
    route,
    experimental: {
      clash_api: {
        external_controller: `${LOOPBACK}:${settings.clashApiPort}`,
        secret: clashApiSecret,
        default_mode: routingMode[0].toUpperCase() + routingMode.slice(1),
      },
      ...(cacheFilePath || route.rule_set ? {
        cache_file: { enabled: true, ...(cacheFilePath ? { path: cacheFilePath } : {}) },
      } : {}),
    },
  };
}

function finishProbeRouting(
  options: ProbeBatchConfigOptions | ProbePoolConfigOptions,
  inboundTags: string[], rules: Array<Record<string, unknown>>, outbounds: Array<Record<string, unknown>>,
) {
  const modern = options.schema === 'modern';
  const defaultInterface = options.defaultInterface?.trim() || undefined;
  const route: Record<string, unknown> = { rules };
  if (modern) {
    if (inboundTags.length) rules.push({ inbound: inboundTags, invert: true, action: 'reject' });
    route.default_domain_resolver = 'dns-local';
  } else {
    outbounds.push({ type: 'block', tag: 'probe-block' });
    route.final = 'probe-block';
  }

  if (defaultInterface) {
    route.default_interface = defaultInterface;
    const probeDirectDns = buildProbeDirectDnsServer(options.dnsDirect, modern, 'probe-direct');
    if (probeDirectDns) {
      const resolver = directDnsResolver(options.ipv6Enabled === true);
      if (modern) route.default_domain_resolver = resolver;
      else outbounds.push({ type: 'direct', tag: 'probe-direct' });
      const dns = { strategy: resolver.strategy, servers: [probeDirectDns], ...(!modern ? { final: 'dns-direct' } : {}) };
      return { dns, route };
    }
  }
  return modern ? { dns: { strategy: 'prefer_ipv4', servers: [{ type: 'local', tag: 'dns-local' }] }, route } : { route };
}

export function buildProbeBatchConfig(options: ProbeBatchConfigOptions): ProbeBatchConfigResult {
  const { nodes, startPort, logLevel = 'warn', schema, hysteria2DefaultUpMbps, hysteria2DefaultDownMbps } = options;
  if (!isPort(startPort) || (nodes.length > 0 && !isPort(startPort + nodes.length - 1))) {
    throw new RangeError('Probe ports must be within 1–65535');
  }
  const modern = schema === 'modern';
  const outbounds: Array<Record<string, unknown>> = [];
  const endpoints: Array<Record<string, unknown>> = [];
  const inbounds: Array<Record<string, unknown>> = [];
  const rules: Array<Record<string, unknown>> = [];
  const inboundTags: string[] = [];
  const portMap: ProbeBatchConfigResult['portMap'] = [];
  const skipped: NonNullable<ProbeBatchConfigResult['skipped']> = [];
  nodes.forEach((node, index) => {
    const port = startPort + index;
    const tag = `probe-node-${index + 1}`;
    const inbound = `probe-in-${index + 1}`;
    try {
      if (node.protocol === 'wireguard' && (modern || node.persistentKeepaliveInterval)) {
        endpoints.push(buildWireGuardEndpoint(node, tag));
      } else {
        outbounds.push(buildOutboundFromNode(node, tag, { hysteria2DefaultUpMbps, hysteria2DefaultDownMbps }, schema));
      }
    } catch (error) {
      skipped.push({ nodeId: node.id, error: error instanceof Error ? error.message : 'Unsupported node configuration' });
      return;
    }
    inboundTags.push(inbound);
    inbounds.push(mixedInbound(inbound, port));
    rules.push({ inbound, ...routeTo(tag) });
    portMap.push({ nodeId: node.id, port, tag });
  });
  const routing = finishProbeRouting(options, inboundTags, rules, outbounds);
  return {
    config: {
      log: { level: logLevel, timestamp: true },
      inbounds,
      outbounds,
      ...(endpoints.length ? { endpoints } : {}),
      ...routing,
    },
    portMap,
    ...(skipped.length ? { skipped } : {}),
  };
}

/** One independent selector per worker. Node tags stay stable when a peer is skipped. */
export function buildProbePoolConfig(options: ProbePoolConfigOptions): ProbePoolConfigResult {
  const { nodes, schema, clashApiPort, clashApiSecret } = options;
  if (!isPort(clashApiPort) || !options.workerPorts.every(isPort)) {
    throw new RangeError('Probe and Clash API ports must be within 1–65535');
  }
  if (!clashApiSecret.trim()) throw new Error('Probe Clash API secret must not be blank');

  const modern = schema === 'modern';
  const outbounds: Array<Record<string, unknown>> = [];
  const endpoints: Array<Record<string, unknown>> = [];
  const nodeTags: ProbePoolConfigResult['nodeTags'] = [];
  const skipped: NonNullable<ProbePoolConfigResult['skipped']> = [];
  nodes.forEach((node, index) => {
    const tag = `probe-node-${index + 1}`;
    try {
      const endpoint = node.protocol === 'wireguard' && (modern || !!node.persistentKeepaliveInterval);
      const compiled = endpoint
        ? buildWireGuardEndpoint(node, tag)
        : buildOutboundFromNode(node, tag, options, schema);
      if (!compiled || !isUsableSecondaryNode(node, schema)) {
        throw new Error(`Invalid or unsupported ${node.protocol} node`);
      }
      (endpoint ? endpoints : outbounds).push(compiled);
      nodeTags.push({ nodeId: node.id, tag });
    } catch (error) {
      skipped.push({ nodeId: node.id, error: error instanceof Error ? error.message : 'Unsupported node configuration' });
    }
  });

  const workerPorts = options.workerPorts.slice(0, nodeTags.length);
  const allNodeTags = nodeTags.map(({ tag }) => tag);
  const selectorTags = workerPorts.map((_, w) => `probe-sel-${w}`);
  const inboundTags = workerPorts.map((_, w) => `probe-in-${w}`);
  const inbounds = workerPorts.map((port, w) => mixedInbound(inboundTags[w], port));
  const rules: Array<Record<string, unknown>> = [];
  selectorTags.forEach((tag, w) => {
    outbounds.push({ type: 'selector', tag, outbounds: allNodeTags, default: allNodeTags[0] });
    rules.push({ inbound: inboundTags[w], ...routeTo(tag) });
  });
  const routing = finishProbeRouting(options, inboundTags, rules, outbounds);

  return {
    config: {
      log: { level: options.logLevel ?? 'warn', timestamp: true },
      inbounds,
      outbounds,
      ...(endpoints.length ? { endpoints } : {}),
      ...routing,
      experimental: { clash_api: { external_controller: `${LOOPBACK}:${clashApiPort}`, secret: clashApiSecret } },
    },
    nodeTags, selectorTags, workerPorts, clashApiPort, clashApiSecret,
    ...(skipped.length ? { skipped } : {}),
  };
}

export class SingBoxAdapter implements CoreEngineAdapter {
  buildConfig = buildSingBoxConfig;
  buildOutbound = buildOutboundFromNode;
  buildProbeBatchConfig = buildProbeBatchConfig;
}
