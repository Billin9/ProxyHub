import { stringify } from 'yaml';
import { toClashProxy } from '../nodes/clash.ts';
import type { CandidateNode } from '../nodes/types.ts';
import { normalizeHostname } from '../outbound/index.ts';
import { ALLOWED_PROXY_FIELDS } from '../subscription/parse.ts';
import type { MihomoControllerApi, MihomoProxyInfo } from './mihomo-controller.ts';

/**
 * 探测专用 Mihomo 配置生成与校验。
 *
 * 关键不变量：
 * - 每个活动节点独立的回环 HTTP 监听器（`listeners[].listen: 127.0.0.1` + `proxy: <节点>`）；
 * - 不使用 `proxy-groups` / selector，禁止并发切换共享选择器；
 * - 规则只有 `MATCH,REJECT`，没有 DIRECT 和空规则兜底；
 * - 控制接口只绑定 `127.0.0.1` 并设置独立密钥；
 * - DNS 只指向回环守卫，节点域名在每次实际连接解析时校验公网地址；
 * - 节点字段只允许订阅白名单中的连接字段，禁止 `dialer-proxy` 等改走其他节点/接口的字段。
 */

export const MIHOMO_MATCH_REJECT_RULE = 'MATCH,REJECT';
export const PROBE_CONTROLLER_HOST = '127.0.0.1';
export const PROBE_LISTEN_HOST = '127.0.0.1';
export const PROBE_PROXY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const PROBE_LISTENER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

const RESERVED_PROXY_NAMES = new Set(
  ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'PASS-RULE', 'COMPATIBLE', 'GLOBAL'].map((name) =>
    name.toUpperCase(),
  ),
);

/** 可能改变出站路径或绕过隔离的节点字段，一律拒绝。 */
const FORBIDDEN_PROXY_FIELDS = new Set(['dialer-proxy', 'interface-name', 'routing-mark']);

const PROBE_PROXY_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export const POLICY_GROUP_TYPES = new Set([
  'selector',
  'urltest',
  'fallback',
  'loadbalance',
  'relay',
]);

export class MihomoConfigValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MihomoConfigValidationError';
    this.code = code;
  }
}

export interface MihomoProbeBindingSpec {
  /** 候选内部标识（如 nodeKey），只用于日志和归属记录，不参与 Mihomo 配置。 */
  nodeId: string;
  /** 内部唯一代理名，必须匹配 PROBE_PROXY_NAME_PATTERN 且不与内置代理重名。 */
  proxyName: string;
  /** 独立监听器名称。 */
  listenerName: string;
  /** 回环监听端口。 */
  listenerPort: number;
  /** Clash 代理字段（name 会被强制改为 proxyName；只允许节点白名单字段）。 */
  proxy: Record<string, unknown>;
}

export interface MihomoProbeListenerConfig {
  name: string;
  type: 'http';
  port: number;
  listen: '127.0.0.1';
  proxy: string;
}

export interface MihomoProbeDnsConfig {
  enable: true;
  ipv6: boolean;
  'enhanced-mode': 'redir-host';
  'use-hosts': false;
  'use-system-hosts': false;
  'respect-rules': false;
  'cache-algorithm': 'lru';
  'proxy-server-nameserver': string[];
  nameserver: string[];
}

export interface MihomoProbeConfig {
  'mixed-port': 0;
  port: 0;
  'socks-port': 0;
  'redir-port': 0;
  'tproxy-port': 0;
  'allow-lan': false;
  'bind-address': '127.0.0.1';
  mode: 'rule';
  'log-level': 'silent' | 'error' | 'warning' | 'info' | 'debug';
  ipv6: boolean;
  'geo-auto-update': false;
  'external-controller': string;
  secret: string;
  'external-ui': '';
  profile: { 'store-selected': false; 'store-fake-ip': false };
  dns: MihomoProbeDnsConfig;
  proxies: Record<string, unknown>[];
  rules: ['MATCH,REJECT'];
  listeners: MihomoProbeListenerConfig[];
}

export interface MihomoProbeConfigInput {
  controllerPort: number;
  secret: string;
  guardDnsPort: number;
  ipv6: boolean;
  bindings: readonly MihomoProbeBindingSpec[];
  logLevel?: 'silent' | 'error' | 'warning' | 'info' | 'debug';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function assertPlainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new MihomoConfigValidationError('invalid_proxy', `${label}必须为对象`);
  }
  return value;
}

function assertPort(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new MihomoConfigValidationError('invalid_port', `${label}必须为 1-65535 的整数`);
  }
  return value;
}

function assertValidationPort(value: unknown, label: string): number {
  return assertPort(value, label);
}

function assertSecret(secret: unknown): string {
  if (
    typeof secret !== 'string' ||
    secret.length < 32 ||
    /\s/.test(secret) ||
    /[\u0000-\u001f\u007f]/.test(secret)
  ) {
    throw new MihomoConfigValidationError(
      'invalid_secret',
      'Mihomo 控制接口密钥必须为至少 32 个非空白字符',
    );
  }
  return secret;
}

function assertProxyName(name: unknown, label: string): string {
  if (
    typeof name !== 'string' ||
    !PROBE_PROXY_NAME_PATTERN.test(name) ||
    RESERVED_PROXY_NAMES.has(name.toUpperCase())
  ) {
    throw new MihomoConfigValidationError('invalid_proxy_name', `${label}无效或与内置代理重名`);
  }
  return name;
}

function assertListenerName(name: unknown): string {
  if (typeof name !== 'string' || !PROBE_LISTENER_NAME_PATTERN.test(name)) {
    throw new MihomoConfigValidationError('invalid_listener_name', '探测监听器名称无效');
  }
  return name;
}

function cloneJsonValue(value: unknown, field: string): unknown {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new MihomoConfigValidationError('invalid_proxy', `节点字段 ${field} 不是有效数值`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => cloneJsonValue(item, `${field}[${index}]`));
  }
  if (isPlainRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key.length === 0 || /[\u0000-\u001f\u007f]/.test(key)) {
        throw new MihomoConfigValidationError('invalid_proxy', `节点字段 ${field} 含有无效键名`);
      }
      result[key] = cloneJsonValue(item, `${field}.${key}`);
    }
    return result;
  }
  throw new MihomoConfigValidationError('invalid_proxy', `节点字段 ${field} 类型无效`);
}

/**
 * 清洗单个节点为探测配置可用的 Clash 代理对象。
 * 拒绝非白名单字段、`dialer-proxy`/`interface-name`/`routing-mark`、非法服务器与端口。
 */
export function sanitizeProbeProxy(input: {
  nodeId: string;
  proxyName: string;
  proxy: unknown;
}): Record<string, unknown> {
  if (typeof input.nodeId !== 'string' || input.nodeId.trim().length === 0) {
    throw new MihomoConfigValidationError('invalid_node', '节点标识不能为空');
  }
  if (/[\u0000-\u001f\u007f]/.test(input.nodeId)) {
    throw new MihomoConfigValidationError('invalid_node', '节点标识包含无效字符');
  }
  const proxyName = assertProxyName(input.proxyName, '节点代理名称');
  const proxy = assertPlainRecord(input.proxy, '节点代理配置');

  const sanitized: Record<string, unknown> = {};
  for (const key of Object.keys(proxy)) {
    if (key === 'name') continue;
    if (FORBIDDEN_PROXY_FIELDS.has(key)) {
      throw new MihomoConfigValidationError('forbidden_proxy_field', `节点字段 ${key} 不允许用于探测`);
    }
    if (!ALLOWED_PROXY_FIELDS.has(key)) {
      throw new MihomoConfigValidationError('forbidden_proxy_field', `节点字段 ${key} 不在允许范围内`);
    }
    sanitized[key] = cloneJsonValue(proxy[key], key);
  }

  const type = sanitized['type'];
  if (typeof type !== 'string' || !PROBE_PROXY_TYPE_PATTERN.test(type.toLowerCase())) {
    throw new MihomoConfigValidationError('invalid_proxy', '节点协议类型无效');
  }
  const serverRaw = sanitized['server'];
  if (typeof serverRaw !== 'string' || serverRaw.trim().length === 0) {
    throw new MihomoConfigValidationError('invalid_proxy', '节点服务器地址不能为空');
  }
  const server = normalizeHostname(serverRaw);
  if (server.length === 0 || server.length > 253 || /[\s\u0000-\u001f\u007f]/.test(server)) {
    throw new MihomoConfigValidationError('invalid_proxy', '节点服务器地址格式无效');
  }
  const port = assertPort(sanitized['port'], '节点端口');

  sanitized['name'] = proxyName;
  sanitized['type'] = type.toLowerCase();
  sanitized['server'] = server;
  sanitized['port'] = port;
  return sanitized;
}

/** 从产品候选节点生成探测代理对象；协议不兼容时沿用节点转换器的明确错误。 */
export function buildProbeProxyFromCandidate(
  node: CandidateNode,
  proxyName: string,
): Record<string, unknown> {
  const clashProxy = toClashProxy(node, { displayName: proxyName });
  return sanitizeProbeProxy({
    nodeId: node.nodeKey,
    proxyName,
    proxy: clashProxy as unknown as Record<string, unknown>,
  });
}

/**
 * 生成完整的探测 Mihomo 配置（含 0 个或多个活动节点）。
 * 生成后会执行 `validateMihomoProbeConfig` 不变量检查。
 */
export function buildMihomoProbeConfig(input: MihomoProbeConfigInput): MihomoProbeConfig {
  const controllerPort = assertPort(input.controllerPort, 'Mihomo 控制端口');
  const guardDnsPort = assertPort(input.guardDnsPort, 'DNS 守卫端口');
  if (!Number.isInteger(input.guardDnsPort) || guardDnsPort === controllerPort) {
    throw new MihomoConfigValidationError('invalid_port', 'DNS 守卫端口不能与控制端口相同');
  }
  const secret = assertSecret(input.secret);
  if (typeof input.ipv6 !== 'boolean') {
    throw new MihomoConfigValidationError('invalid_options', 'ipv6 选项必须为布尔值');
  }
  const logLevel = input.logLevel ?? 'warning';

  const proxies: Record<string, unknown>[] = [];
  const listeners: MihomoProbeListenerConfig[] = [];
  const seenNodeIds = new Set<string>();
  const seenProxyNames = new Set<string>();
  const seenListenerNames = new Set<string>();
  const seenPorts = new Set<number>([controllerPort, guardDnsPort]);

  for (const binding of input.bindings) {
    if (typeof binding !== 'object' || binding === null) {
      throw new MihomoConfigValidationError('invalid_binding', '节点绑定项格式无效');
    }
    if (typeof binding.nodeId !== 'string' || binding.nodeId.length === 0) {
      throw new MihomoConfigValidationError('invalid_binding', '节点绑定缺少节点标识');
    }
    if (seenNodeIds.has(binding.nodeId)) {
      throw new MihomoConfigValidationError('duplicate_node', '同一节点不能绑定多个监听器');
    }
    seenNodeIds.add(binding.nodeId);
    const proxyName = assertProxyName(binding.proxyName, '节点代理名称');
    if (seenProxyNames.has(proxyName)) {
      throw new MihomoConfigValidationError('duplicate_proxy_name', '节点代理名称重复');
    }
    seenProxyNames.add(proxyName);
    const listenerName = assertListenerName(binding.listenerName);
    if (seenListenerNames.has(listenerName)) {
      throw new MihomoConfigValidationError('duplicate_listener_name', '监听器名称重复');
    }
    seenListenerNames.add(listenerName);
    const listenerPort = assertPort(binding.listenerPort, '探测监听器端口');
    if (seenPorts.has(listenerPort)) {
      throw new MihomoConfigValidationError('duplicate_port', '探测监听器端口重复或与内部端口冲突');
    }
    seenPorts.add(listenerPort);

    proxies.push(
      sanitizeProbeProxy({
        nodeId: binding.nodeId,
        proxyName,
        proxy: binding.proxy,
      }),
    );
    listeners.push({
      name: listenerName,
      type: 'http',
      port: listenerPort,
      listen: PROBE_LISTEN_HOST,
      proxy: proxyName,
    });
  }

  const guardDns = `udp://127.0.0.1:${guardDnsPort}`;
  const config: MihomoProbeConfig = {
    'mixed-port': 0,
    port: 0,
    'socks-port': 0,
    'redir-port': 0,
    'tproxy-port': 0,
    'allow-lan': false,
    'bind-address': PROBE_LISTEN_HOST,
    mode: 'rule',
    'log-level': logLevel,
    ipv6: input.ipv6,
    'geo-auto-update': false,
    'external-controller': `${PROBE_CONTROLLER_HOST}:${controllerPort}`,
    secret,
    'external-ui': '',
    profile: { 'store-selected': false, 'store-fake-ip': false },
    dns: {
      enable: true,
      ipv6: input.ipv6,
      'enhanced-mode': 'redir-host',
      'use-hosts': false,
      'use-system-hosts': false,
      'respect-rules': false,
      'cache-algorithm': 'lru',
      'proxy-server-nameserver': [guardDns],
      nameserver: [guardDns],
    },
    proxies,
    rules: [MIHOMO_MATCH_REJECT_RULE],
    listeners,
  };
  validateMihomoProbeConfig(config);
  return config;
}

const TOP_LEVEL_KEYS = new Set([
  'mixed-port',
  'port',
  'socks-port',
  'redir-port',
  'tproxy-port',
  'allow-lan',
  'bind-address',
  'mode',
  'log-level',
  'ipv6',
  'geo-auto-update',
  'external-controller',
  'secret',
  'external-ui',
  'profile',
  'dns',
  'proxies',
  'rules',
  'listeners',
]);

/** 校验生成后的完整配置不变量；任何不满足都抛错，禁止写入或重载。 */
export function validateMihomoProbeConfig(config: unknown): asserts config is MihomoProbeConfig {
  const root = assertPlainRecord(config, 'Mihomo 配置');
  if ('proxy-groups' in root) {
    throw new MihomoConfigValidationError('selector_forbidden', '不得配置 proxy-groups 或共享选择器');
  }
  for (const key of Object.keys(root)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new MihomoConfigValidationError('forbidden_config_key', `配置包含不允许的顶层字段 ${key}`);
    }
  }
  for (const key of ['mixed-port', 'port', 'socks-port', 'redir-port', 'tproxy-port']) {
    if (root[key] !== 0) {
      throw new MihomoConfigValidationError('public_port_exposed', `配置字段 ${key} 必须为 0`);
    }
  }
  if (root['allow-lan'] !== false) {
    throw new MihomoConfigValidationError('lan_exposed', 'allow-lan 必须为 false');
  }
  if (root['bind-address'] !== PROBE_LISTEN_HOST) {
    throw new MihomoConfigValidationError('non_loopback_bind', 'bind-address 必须为 127.0.0.1');
  }
  if (root['mode'] !== 'rule') {
    throw new MihomoConfigValidationError('invalid_mode', 'Mihomo 运行模式必须为 rule');
  }
  const logLevel = root['log-level'];
  if (
    logLevel !== 'silent' &&
    logLevel !== 'error' &&
    logLevel !== 'warning' &&
    logLevel !== 'info' &&
    logLevel !== 'debug'
  ) {
    throw new MihomoConfigValidationError('invalid_log_level', 'Mihomo 日志级别无效');
  }
  if (typeof root['ipv6'] !== 'boolean') {
    throw new MihomoConfigValidationError('invalid_ipv6', 'ipv6 选项必须为布尔值');
  }
  if (root['geo-auto-update'] !== false) {
    throw new MihomoConfigValidationError('geo_update_enabled', '必须关闭 geo-auto-update');
  }

  const controller = root['external-controller'];
  if (typeof controller !== 'string' || !controller.startsWith(`${PROBE_CONTROLLER_HOST}:`)) {
    throw new MihomoConfigValidationError('controller_not_loopback', '控制接口必须绑定回环地址');
  }
  const controllerPortText = controller.slice(PROBE_CONTROLLER_HOST.length + 1);
  if (!/^\d+$/.test(controllerPortText)) {
    throw new MihomoConfigValidationError('invalid_port', '控制接口端口无效');
  }
  const controllerPort = Number(controllerPortText);
  assertValidationPort(controllerPort, '控制接口端口');
  const secret = assertSecret(root['secret']);
  if (secret.length < 32) {
    throw new MihomoConfigValidationError('invalid_secret', '控制接口密钥长度不足');
  }
  if (root['external-ui'] !== '') {
    throw new MihomoConfigValidationError('external_ui_enabled', '不得启用控制面板 external-ui');
  }

  const profile = root['profile'];
  if (!isPlainRecord(profile) || profile['store-selected'] !== false || profile['store-fake-ip'] !== false) {
    throw new MihomoConfigValidationError('profile_persistence', '不得持久化选择项或 fake-ip');
  }

  const dns = root['dns'];
  if (!isPlainRecord(dns)) {
    throw new MihomoConfigValidationError('invalid_dns', 'DNS 配置无效');
  }
  if (dns['enable'] !== true) {
    throw new MihomoConfigValidationError('dns_disabled', '必须启用 DNS 守卫配置');
  }
  if (dns['ipv6'] !== root['ipv6']) {
    throw new MihomoConfigValidationError('dns_ipv6_mismatch', 'DNS ipv6 选项必须与顶层一致');
  }
  if (dns['enhanced-mode'] !== 'redir-host') {
    throw new MihomoConfigValidationError('invalid_dns_mode', 'DNS 模式必须为 redir-host');
  }
  if (dns['use-hosts'] !== false || dns['use-system-hosts'] !== false) {
    throw new MihomoConfigValidationError('hosts_bypass', '不得启用 hosts / system-hosts 解析');
  }
  if (dns['respect-rules'] !== false) {
    throw new MihomoConfigValidationError('dns_rules_bypass', 'DNS respect-rules 必须关闭');
  }
  const dnsPorts = new Set<number>();
  for (const key of ['proxy-server-nameserver', 'nameserver'] as const) {
    const servers = dns[key];
    if (!Array.isArray(servers) || servers.length === 0) {
      throw new MihomoConfigValidationError('invalid_dns', `${key} 必须指向回环 DNS 守卫`);
    }
    for (const entry of servers) {
      if (typeof entry !== 'string') {
        throw new MihomoConfigValidationError('invalid_dns', `${key} 地址无效`);
      }
      const match = /^udp:\/\/127\.0\.0\.1:(\d+)$/.exec(entry);
      if (!match) {
        throw new MihomoConfigValidationError('dns_not_guard', `${key} 只能指向回环 DNS 守卫`);
      }
      const port = Number(match[1]);
      assertValidationPort(port, 'DNS 守卫端口');
      dnsPorts.add(port);
    }
  }
  if (dnsPorts.size !== 1) {
    throw new MihomoConfigValidationError('dns_guard_mismatch', 'DNS 服务器必须指向同一个回环守卫');
  }
  const guardDnsPort = [...dnsPorts][0] as number;
  if (guardDnsPort === controllerPort) {
    throw new MihomoConfigValidationError('duplicate_port', 'DNS 守卫端口不能与控制端口相同');
  }

  const rules = root['rules'];
  if (
    !Array.isArray(rules) ||
    rules.length !== 1 ||
    rules[0] !== MIHOMO_MATCH_REJECT_RULE
  ) {
    throw new MihomoConfigValidationError('invalid_rules', '规则必须且只能为 MATCH,REJECT 兜底');
  }

  const proxies = root['proxies'];
  const listeners = root['listeners'];
  if (!Array.isArray(proxies)) throw new MihomoConfigValidationError('invalid_proxies', 'proxies 必须为列表');
  if (!Array.isArray(listeners)) throw new MihomoConfigValidationError('invalid_listeners', 'listeners 必须为列表');

  const proxyNames = new Set<string>();
  for (const proxy of proxies) {
    const record = assertPlainRecord(proxy, '代理条目');
    for (const key of Object.keys(record)) {
      if (key === 'name') continue;
      if (FORBIDDEN_PROXY_FIELDS.has(key)) {
        throw new MihomoConfigValidationError('forbidden_proxy_field', `代理条目包含禁止字段 ${key}`);
      }
      if (!ALLOWED_PROXY_FIELDS.has(key)) {
        throw new MihomoConfigValidationError('forbidden_proxy_field', `代理条目包含未知字段 ${key}`);
      }
    }
    const name = assertProxyName(record['name'], '代理条目名称');
    if (proxyNames.has(name)) {
      throw new MihomoConfigValidationError('duplicate_proxy_name', '代理条目名称重复');
    }
    proxyNames.add(name);
    if (typeof record['type'] !== 'string' || !PROBE_PROXY_TYPE_PATTERN.test(record['type'].toLowerCase())) {
      throw new MihomoConfigValidationError('invalid_proxy', '代理条目协议类型无效');
    }
    const server = record['server'];
    if (typeof server !== 'string' || normalizeHostname(server).length === 0) {
      throw new MihomoConfigValidationError('invalid_proxy', '代理条目服务器地址无效');
    }
    assertValidationPort(record['port'], '代理条目端口');
  }

  const listenerNames = new Set<string>();
  const listenerPorts = new Set<number>();
  const referencedProxies = new Set<string>();
  for (const listener of listeners) {
    const record = assertPlainRecord(listener, '监听器条目');
    const keys = Object.keys(record);
    if (
      keys.length !== 5 ||
      !keys.includes('name') ||
      !keys.includes('type') ||
      !keys.includes('port') ||
      !keys.includes('listen') ||
      !keys.includes('proxy')
    ) {
      throw new MihomoConfigValidationError('invalid_listener', '监听器条目字段不符合约定');
    }
    const name = assertListenerName(record['name']);
    if (listenerNames.has(name)) {
      throw new MihomoConfigValidationError('duplicate_listener_name', '监听器名称重复');
    }
    listenerNames.add(name);
    if (record['type'] !== 'http') {
      throw new MihomoConfigValidationError('invalid_listener', '探测监听器类型必须为 http');
    }
    if (record['listen'] !== PROBE_LISTEN_HOST) {
      throw new MihomoConfigValidationError('non_loopback_listener', '探测监听器必须绑定回环地址');
    }
    const port = assertValidationPort(record['port'], '探测监听器端口');
    if (port === controllerPort || port === guardDnsPort || listenerPorts.has(port)) {
      throw new MihomoConfigValidationError('duplicate_port', '探测监听器端口重复或与内部端口冲突');
    }
    listenerPorts.add(port);
    const proxyName = record['proxy'];
    if (typeof proxyName !== 'string' || !proxyNames.has(proxyName)) {
      throw new MihomoConfigValidationError('listener_proxy_missing', '监听器引用了不存在的节点代理');
    }
    if (referencedProxies.has(proxyName)) {
      throw new MihomoConfigValidationError('duplicate_listener_proxy', '同一节点代理不能绑定多个监听器');
    }
    referencedProxies.add(proxyName);
  }
  for (const proxyName of proxyNames) {
    if (!referencedProxies.has(proxyName)) {
      throw new MihomoConfigValidationError('proxy_without_listener', '节点代理缺少独立监听器');
    }
  }
}

/** 渲染为 YAML 文本；默认不使用锚点/别名，避免配置结构歧义。 */
export function renderMihomoProbeConfigYaml(config: MihomoProbeConfig): string {
  validateMihomoProbeConfig(config);
  return stringify(config, { aliasDuplicateObjects: false, lineWidth: 0 });
}

export interface RuntimePolicyIssue {
  code: string;
  message: string;
  /** 与具体代理条目相关时给出代理名，便于精确判定归属。 */
  proxyName?: string;
}

export interface RuntimePolicyReport {
  ok: boolean;
  issues: RuntimePolicyIssue[];
  version: string | null;
  proxyNames: string[];
  ruleCount: number;
}

export interface RuntimePolicyExpectation {
  expectedProxyNames: readonly string[];
}

const BUILTIN_PROXY_NAMES = new Set(
  ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'PASS-RULE', 'COMPATIBLE', 'GLOBAL'].map((name) =>
    name.toUpperCase(),
  ),
);

/**
 * 校验 Mihomo 运行时策略：监听范围、规则兜底、代理集合与节点存在性。
 * 用于启动后、每次配置重载后以及探测过程中的归属校验。
 */
export async function verifyRuntimePolicy(
  controller: MihomoControllerApi,
  expectation: RuntimePolicyExpectation,
): Promise<RuntimePolicyReport> {
  const issues: RuntimePolicyIssue[] = [];
  let version: string | null = null;
  let proxyNames: string[] = [];
  let ruleCount = 0;

  try {
    const versionInfo = await controller.getVersion();
    version = versionInfo.version;
  } catch {
    issues.push({ code: 'version_unavailable', message: '无法读取 Mihomo 版本' });
  }

  try {
    const configs = await controller.getConfigs();
    if (configs['allow-lan'] !== false) {
      issues.push({ code: 'lan_exposed', message: 'Mihomo 允许局域网访问' });
    }
    for (const key of ['port', 'socks-port', 'redir-port', 'tproxy-port', 'mixed-port']) {
      const value = configs[key];
      if (value !== undefined && value !== 0) {
        issues.push({ code: 'public_port_exposed', message: `Mihomo 配置字段 ${key} 不为 0` });
      }
    }
    const bindAddress = configs['bind-address'];
    if (typeof bindAddress === 'string' && bindAddress !== '' && bindAddress !== '127.0.0.1') {
      issues.push({ code: 'non_loopback_bind', message: 'Mihomo 绑定地址不是回环地址' });
    }
    if (configs['mode'] !== 'rule') {
      issues.push({ code: 'invalid_mode', message: 'Mihomo 运行模式不是 rule' });
    }
    const tun = configs['tun'];
    if (isPlainRecord(tun) && tun['enable'] === true) {
      issues.push({ code: 'tun_enabled', message: 'Mihomo TUN 模式不允许启用' });
    }
  } catch {
    issues.push({ code: 'configs_unavailable', message: '无法读取 Mihomo 运行配置' });
  }

  try {
    const rules = await controller.getRules();
    ruleCount = rules.length;
    if (rules.length === 0) {
      issues.push({ code: 'rules_empty', message: 'Mihomo 规则为空，可能回退直连' });
    } else {
      const last = rules[rules.length - 1];
      if (!last || last.type.toLowerCase() !== 'match' || last.proxy.toUpperCase() !== 'REJECT') {
        issues.push({ code: 'fallback_not_reject', message: 'Mihomo 兜底规则不是 MATCH,REJECT' });
      }
      for (const rule of rules) {
        if (rule.proxy.toUpperCase() === 'DIRECT') {
          issues.push({ code: 'direct_rule', message: 'Mihomo 存在指向上游 DIRECT 的规则' });
        }
      }
      if (rules.length !== 1) {
        issues.push({ code: 'unexpected_rules', message: 'Mihomo 规则集合与探测配置不一致' });
      }
    }
  } catch {
    issues.push({ code: 'rules_unavailable', message: '无法读取 Mihomo 规则' });
  }

  try {
    const proxies = await controller.getProxies();
    proxyNames = Object.keys(proxies).sort();
    for (const expected of expectation.expectedProxyNames) {
      const proxy = proxies[expected];
      if (!proxy) {
        issues.push({ code: 'proxy_missing', message: `节点代理 ${expected} 不存在`, proxyName: expected });
        continue;
      }
      if (POLICY_GROUP_TYPES.has(proxy.type.toLowerCase())) {
        issues.push({
          code: 'proxy_not_node',
          message: `节点代理 ${expected} 被替换为策略组`,
          proxyName: expected,
        });
      }
    }
    for (const [name, proxy] of Object.entries(proxies)) {
      if (BUILTIN_PROXY_NAMES.has(name.toUpperCase())) continue;
      if (POLICY_GROUP_TYPES.has(proxy.type.toLowerCase())) {
        issues.push({ code: 'selector_forbidden', message: `运行时存在策略组 ${name}` });
      }
    }
  } catch {
    issues.push({ code: 'proxies_unavailable', message: '无法读取 Mihomo 代理列表' });
  }

  return {
    ok: issues.length === 0,
    issues,
    version,
    proxyNames,
    ruleCount,
  };
}

/** 代理条目是否属于策略组（用于配置/运行时校验）。 */
export function isPolicyGroupProxy(proxy: MihomoProxyInfo): boolean {
  return POLICY_GROUP_TYPES.has(proxy.type.toLowerCase());
}
