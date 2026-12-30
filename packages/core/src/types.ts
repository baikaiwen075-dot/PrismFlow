export type ProxyProtocol =
  | 'vless'
  | 'vmess'
  | 'trojan'
  | 'shadowsocks'
  | 'hysteria2'
  | 'tuic'
  | 'wireguard'
  | 'socks'
  | 'http';

export interface RealitySettings {
  publicKey: string;
  shortId?: string;
}

export interface TlsSettings {
  enabled: boolean;
  serverName?: string;
  insecure?: boolean;
  alpn?: string[];
  fingerprint?: string;
  reality?: RealitySettings;
  disableSni?: boolean;
  certificatePublicKeySha256?: string[];
}

export interface TransportSettings {
  type: 'tcp' | 'ws' | 'grpc' | 'http' | 'httpupgrade';
  path?: string;
  host?: string;
  serviceName?: string;
  headers?: Record<string, string>;
  maxEarlyData?: number;
  earlyDataHeaderName?: string;
}

export interface NodeMetrics {
  tcpingMs?: number | null;
  realDelayMs?: number | null;
  /** Megabits per second. */
  speedMbps?: number | null;
  lastTestedAt?: number;
}

interface ProxyNodeBase {
  id: string;
  name: string;
  server: string;
  port: number;
  groupId: string;
  rawUri?: string;
  tls?: TlsSettings;
  transport?: TransportSettings;
  metrics?: NodeMetrics;
  createdAt: number;
  updatedAt: number;
}

export type ProxyNode = ProxyNodeBase & (
  | { protocol: 'vless'; uuid: string; flow?: string; encryption?: string }
  | { protocol: 'vmess'; uuid: string; alterId?: number; security?: string; transportHeaderType?: string }
  | { protocol: 'trojan'; password: string }
  | { protocol: 'shadowsocks'; method: string; password: string; plugin?: string; pluginOpts?: string }
  | { protocol: 'hysteria2'; password: string; obfs?: string; obfsPassword?: string; upMbps?: number; downMbps?: number }
  | { protocol: 'tuic'; uuid: string; password: string; congestionControl?: string; udpRelayMode?: string; zeroRttHandshake?: boolean }
  | {
      protocol: 'wireguard';
      privateKey: string;
      peerPublicKey: string;
      localAddress: string[];
      preSharedKey?: string;
      reserved?: number[];
      mtu?: number;
      allowedIps?: string[];
      persistentKeepaliveInterval?: number;
    }
  | { protocol: 'socks'; username?: string; password?: string; version?: '4' | '4a' | '5' }
  | { protocol: 'http'; username?: string; password?: string }
);

export interface SubscriptionUsage {
  upload: number;
  download: number;
  total: number;
  /** Unix timestamp in seconds. */
  expire: number;
}

export interface SubscriptionGroup {
  id: string;
  name: string;
  url?: string;
  enabled: boolean;
  autoUpdateIntervalHours: number;
  lastUpdatedAt: number | null;
  userAgent?: string;
  filterRegex?: string;
  excludeRegex?: string;
  usage?: SubscriptionUsage;
}

export type RoutingMode = 'rule' | 'global' | 'direct';
export type RuleMatchType = 'domain' | 'domain_suffix' | 'domain_keyword' | 'ip_cidr' | 'process_name' | 'port';
export type RuleAction = 'proxy' | 'direct' | 'block';

export type RouteTarget =
  | { type: 'proxy' }
  | { type: 'direct' }
  | { type: 'block' }
  | { type: 'node'; nodeId: string }
  | { type: 'group'; groupId: string; strategy?: 'urltest' | 'first' };

export type ScenarioPresetKey = 'ai' | 'youtube' | 'streaming' | 'github' | 'telegram' | 'google' | 'custom';

export interface ScenarioRule {
  id: string;
  enabled: boolean;
  presetKey: ScenarioPresetKey;
  name: string;
  description?: string;
  ruleSetUrls: string[];
  extraDomainSuffixes?: string[];
  target: RouteTarget;
  /** Lower priorities match first. */
  priority: number;
}

export interface RoutingRule {
  id: string;
  enabled: boolean;
  name: string;
  matchType: RuleMatchType;
  values: string[];
  action: RuleAction;
  targetNodeId?: string;
  targetGroupId?: string;
  /** Lower priorities match first. */
  priority: number;
}

export type SystemProxyMode = 'clear' | 'set' | 'keep';
export type TunStack = 'system' | 'gvisor' | 'mixed';

export interface PerAppProxyConfig {
  mode: 'all' | 'include' | 'exclude';
  packages: string[];
}

export interface WebDavSyncConfig {
  enabled: boolean;
  endpoint: string;
  username: string;
  remotePath: string;
  password?: string;
  lastSyncedAt?: number | null;
}

export interface AppSettings {
  mixedPort: number;
  clashApiPort: number;
  allowLan: boolean;
  routingMode: RoutingMode;
  bypassLan: boolean;
  bypassChina: boolean;
  blockAds: boolean;
  blockWebRtcStun?: boolean;
  blockQuic?: boolean;
  chinaRuleSetUrls?: string[];
  adRuleSetUrls?: string[];
  ruleSetSource?: 'sagernet' | 'metacubex' | 'jsdelivr';
  ruleSetUpdateInterval?: '1d' | '3d' | '7d';
  updateRepo?: string;
  ruleSetUrlTestInterval?: string;
  ruleSetMirrorPrefix?: string;
  systemProxyMode: SystemProxyMode;
  tunEnabled: boolean;
  tunStack: TunStack;
  tunMtu: number;
  androidTunMtu?: number;
  ipv6Enabled?: boolean;
  hysteria2DefaultUpMbps?: number;
  hysteria2DefaultDownMbps?: number;
  dnsRemote: string;
  dnsDirect: string;
  fakeIpEnabled: boolean;
  delayTestUrl: string;
  delayTestTimeoutMs: number;
  delayTestConcurrency: number;
  customDelayTestUrls?: string[];
  speedTestUrl: string;
  speedTestTimeoutMs: number;
  speedTestConcurrency: number;
  customSpeedTestUrls?: string[];
  theme: 'system' | 'dark' | 'light';
  language: 'zh-CN' | 'en-US';
  perAppProxy: PerAppProxyConfig;
  webdavSync: WebDavSyncConfig;
}

export type NativePlatform = 'windows' | 'android' | 'linux' | 'macos';

export interface PlatformInfo {
  platform: NativePlatform | 'browser';
  arch?: string;
}

export interface CoreStatus {
  running: boolean;
  connecting?: boolean;
  nodeId?: string;
  coreVersion?: string;
  startedAt?: number;
  error?: string;
}

export interface TrafficTick {
  upBps: number;
  downBps: number;
  upTotal: number;
  downTotal: number;
}

export interface LogEntry {
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'panic';
  message: string;
  timestamp: number;
}

export interface ActiveConnection {
  id: string;
  host?: string;
  destination: string;
  network?: string;
  processName?: string;
  rule?: string;
  chains: string[];
  upload: number;
  download: number;
  startedAt: number;
}

export type NodeTestKind = 'tcping' | 'realDelay' | 'speed';

export type NodeTestResult = { nodeId: string; error?: string } & (
  | { kind: 'tcping'; latencyMs: number; unsupported?: boolean }
  | { kind: 'realDelay'; latencyMs: number }
  | { kind: 'speed'; bytesPerSecond: number; peakBytesPerSecond?: number; bytesDownloaded?: number }
);

export interface TestBatchProgress {
  kind: NodeTestKind;
  completed: number;
  total: number;
  result?: NodeTestResult;
}

export type TestProgress = TestBatchProgress;

export interface InstalledAppInfo {
  packageName: string;
  label: string;
  icon?: string;
  isSystemApp?: boolean;
}

export interface PersistedState {
  nodes: ProxyNode[];
  groups: SubscriptionGroup[];
  rules: RoutingRule[];
  scenarios?: ScenarioRule[];
  routingPresetVersion?: number;
  settings: AppSettings;
  activeNodeId: string | null;
}

export interface SubscriptionResponse {
  body: string;
  userInfoHeader: string | null;
}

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

export interface CoreUpdateCheckResult {
  currentVersion: string | null;
  latestVersion: string;
  hasUpdate: boolean;
}

export interface AppUpdateInstallResult {
  started: boolean;
  version?: string;
  action: 'restarting' | 'installer_opened' | 'permission_required' | 'ready_to_install' | 'up_to_date';
}

export interface UpdateProgressEvent {
  target: 'app' | 'core' | 'rulesets';
  stage: 'checking' | 'downloading' | 'verifying' | 'installing' | 'restarting' | 'done' | 'error';
  receivedBytes?: number;
  totalBytes?: number;
  bytesPerSecond?: number;
  message?: string;
}

export interface PrismBridge {
  getPlatformInfo(): Promise<PlatformInfo>;
  getCoreStatus(): Promise<CoreStatus>;
  selectNode?(nodeId: string, outboundTag: string): Promise<boolean>;
  setRoutingMode?(mode: RoutingMode): Promise<boolean>;
  getTelemetrySnapshot?(): Promise<{ history: TrafficTick[]; logs: LogEntry[] }>;
  onStatusChange?(listener: (status: CoreStatus) => void): () => void;
  onStateChange?(listener: (state: PersistedState) => void): () => void;
  startProxy(nodeId: string, configJson: string, settings: AppSettings): Promise<void>;
  stopProxy(): Promise<void>;
  restartProxy(nodeId: string, configJson: string, settings: AppSettings): Promise<void>;
  loadState(): Promise<PersistedState>;
  saveState(state: PersistedState): Promise<void>;
  fetchSubscription(url: string, userAgent?: string): Promise<SubscriptionResponse>;
  testTcping(
    nodes: ProxyNode[],
    timeoutMs: number,
    concurrency: number,
    onProgress?: (progress: TestBatchProgress) => void,
  ): Promise<NodeTestResult[]>;
  testRealDelay(
    nodes: ProxyNode[],
    settings: AppSettings,
    onProgress?: (progress: TestBatchProgress) => void,
  ): Promise<NodeTestResult[]>;
  testDownloadSpeed(
    nodes: ProxyNode[],
    settings: AppSettings,
    onProgress?: (progress: TestBatchProgress) => void,
  ): Promise<NodeTestResult[]>;
  cancelTests(): Promise<void>;
  setSystemProxy(mode: SystemProxyMode, host: string, port: number, bypass?: string[]): Promise<void>;
  checkAdminPrivileges(): Promise<boolean>;
  relaunchAsAdmin?(): Promise<void>;
  captureScreenQrImages?(): Promise<string[]>;
  scanNativeQr?(mode: 'camera' | 'gallery'): Promise<string | null>;
  downloadCore(version?: string): Promise<void>;
  getCoreVersion(): Promise<string | null>;
  getAppVersion(): Promise<string>;
  checkAppUpdate(repo: string): Promise<UpdateCheckResult>;
  checkCoreUpdate?(): Promise<CoreUpdateCheckResult>;
  installAppUpdate?(repo?: string): Promise<AppUpdateInstallResult>;
  onUpdateProgress?(listener: (event: UpdateProgressEvent) => void): () => void;
  openExternalUrl(url: string): Promise<void>;
  getInstalledApps(): Promise<InstalledAppInfo[]>;
  setPerAppProxy(config: PerAppProxyConfig): Promise<void>;
  onTraffic(listener: (tick: TrafficTick) => void): () => void;
  onLog(listener: (entry: LogEntry) => void): () => void;
  getConnections(): Promise<ActiveConnection[]>;
  closeConnection(id: string): Promise<void>;
  closeAllConnections(): Promise<void>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  saveBackupFile?(payload: string): Promise<{ saved: boolean }>;
  webdavTest?(config: WebDavSyncConfig): Promise<{ ok: boolean; status?: number; message?: string }>;
  webdavUpload?(config: WebDavSyncConfig, payload: string): Promise<{ ok: boolean; syncedAt: number }>;
  webdavDownload?(config: WebDavSyncConfig): Promise<{ payload: string }>;
  getRuleSetCacheInfo?(): Promise<{ exists: boolean; sizeBytes: number; updatedAt: number | null }>;
  refreshRuleSetCache?(): Promise<void>;
  syncNativeTheme?(theme: AppSettings['theme']): Promise<void>;
}

export interface SingBoxConfigOptions {
  node: ProxyNode;
  settings: AppSettings;
  rules: RoutingRule[];
  nodes?: ProxyNode[];
  groups?: SubscriptionGroup[];
  scenarios?: ScenarioRule[];
  cacheFilePath?: string;
  logLevel?: LogEntry['level'];
  hotSwitch?: boolean;
  clashApiSecret: string;
  platform?: NativePlatform;
  /** Exact executable path(s) (e.g. Windows sing-box.exe) to bypass TUN directly on desktop. */
  bypassProcessPaths?: string[];
  /** The default uses the sing-box 1.11/1.12 configuration format. */
  schema?: '1.11' | 'modern';
}

export interface ProbeBatchConfigOptions {
  nodes: ProxyNode[];
  startPort: number;
  defaultInterface?: string;
  dnsDirect?: string;
  ipv6Enabled?: boolean;
  logLevel?: string;
  schema?: SingBoxConfigOptions['schema'];
  hysteria2DefaultUpMbps?: number;
  hysteria2DefaultDownMbps?: number;
}

export interface ProbeBatchConfigResult {
  config: Record<string, unknown>;
  portMap: Array<{ nodeId: string; port: number; tag: string }>;
  skipped?: Array<{ nodeId: string; error: string }>;
}

export interface ProbePoolConfigOptions {
  nodes: ProxyNode[];
  workerPorts: number[];
  clashApiPort: number;
  clashApiSecret: string;
  defaultInterface?: string;
  dnsDirect?: string;
  ipv6Enabled?: boolean;
  logLevel?: string;
  schema?: SingBoxConfigOptions['schema'];
  hysteria2DefaultUpMbps?: number;
  hysteria2DefaultDownMbps?: number;
}

export interface ProbePoolConfigResult {
  config: Record<string, unknown>;
  nodeTags: Array<{ nodeId: string; tag: string }>;
  selectorTags: string[];
  workerPorts: number[];
  clashApiPort: number;
  clashApiSecret: string;
  skipped?: Array<{ nodeId: string; error: string }>;
}

export interface CoreEngineAdapter {
  buildConfig(options: SingBoxConfigOptions): Record<string, unknown>;
  buildOutbound(
    node: ProxyNode,
    tag?: string,
    defaults?: Pick<AppSettings, 'hysteria2DefaultUpMbps' | 'hysteria2DefaultDownMbps'>,
    schema?: SingBoxConfigOptions['schema'],
  ): Record<string, unknown>;
  buildProbeBatchConfig(options: ProbeBatchConfigOptions): ProbeBatchConfigResult;
}
