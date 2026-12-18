export const SERVICE_NAME = 'proxyhub';
export const CONTRACT_VERSION = '1';

export const API_PREFIX = '/api';
export const ROUTES = {
  health: '/api/health',
  sample: '/api/sample',
  session: '/api/session',
  sessions: '/api/sessions',
  currentSession: '/api/sessions/current',
  password: '/api/password',
  tasks: '/api/tasks',
  tasksCurrent: '/api/tasks/current',
  taskRequests: '/api/tasks/requests',
  links: '/api/links',
  linksQuick: '/api/links/quick',
  linksShadowrocket: '/api/links/shadowrocket',
  templates: '/api/templates',
  templatesPreview: '/api/templates/preview',
  configSubscriptions: '/api/config-subscriptions',
  sources: '/api/sources',
  homeSnapshot: '/api/home/snapshot',
  homeLimit: '/api/preferences/home-limit',
} as const;

/** 对外监听默认值：容器内监听所有接口；默认明文 HTTP，可选内置 HTTPS 或外部反向代理。 */
export const DEFAULT_HOST = '0.0.0.0';
export const DEFAULT_PORT = 8787;
export const DEFAULT_DATA_DIR = './data';

export const DB_FILENAME = 'proxyhub.sqlite';
export const DATA_SUBDIRS = ['sources', 'templates', 'mihomo'] as const;

/** 内部控制端口与探测监听器只绑定容器内回环地址，不向宿主机发布。 */
export const INTERNAL_BIND_HOST = '127.0.0.1';

/** 客户端在请求头携带请求标识（UUID）；响应 JSON 回显 requestId，并在响应头返回 X-Request-Id。 */
export const REQUEST_ID_HEADER = 'Idempotency-Key';
export const RESPONSE_REQUEST_ID_HEADER = 'X-Request-Id';

export const ENV_KEYS = {
  host: 'PROXYHUB_HOST',
  port: 'PROXYHUB_PORT',
  dataDir: 'PROXYHUB_DATA_DIR',
  webDir: 'PROXYHUB_WEB_DIR',
  /**
   * 部署者指定的访问基址（默认 HTTP，可选 HTTPS）：管理写入来源校验使用该 origin，
   * 订阅地址生成与路径前缀使用其规范化形式；未配置时无法签发/复制订阅链接。
   */
  publicBaseUrl: 'PROXYHUB_PUBLIC_BASE_URL',
  /**
   * 可选内置 HTTPS：证书链（PEM）与私钥（PEM）路径必须同时设置；两者均未设置时默认明文 HTTP。
   * 只设置其中一个、文件不存在/不可读或格式非法时启动失败（不降级回落 HTTP）。
   */
  tlsCertPath: 'PROXYHUB_TLS_CERT_PATH',
  tlsKeyPath: 'PROXYHUB_TLS_KEY_PATH',
  /**
   * 宿主机强制恢复隔离开关：设置为 1/true 时，无论数据卷内状态如何，服务都拒绝全部外部请求，
   * 直到宿主机完成恢复核对并移除该变量后重启。用于挂载旧备份卷前从宿主机隔离服务。
   */
  recoveryIsolated: 'PROXYHUB_RECOVERY_ISOLATED',
  /**
   * 订阅源拉取专用 User-Agent 覆盖（可选），不影响其它 HTTP 请求。
   * 未设置或仅空白时使用默认 Clash 兼容 UA；非空值 trim 后使用；
   * 禁止 CR/LF、控制字符、非可打印 ASCII 与超过 256 字符的值，非法时启动失败（fail-closed）。
   */
  subscriptionUserAgent: 'PROXYHUB_SUBSCRIPTION_USER_AGENT',
} as const;
