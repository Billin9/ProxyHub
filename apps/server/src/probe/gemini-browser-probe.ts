import {
  chromium,
  type Browser,
  type BrowserContext,
  type ElementHandle,
  type Page,
  type Request,
} from 'playwright-core';
import type { RestrictedReason, UnknownReason, WebVerdict } from '@proxyhub/contracts';

/**
 * Gemini 提问界面浏览器探测。
 *
 * 只判断能否通过当前节点进入可用的提问界面：不登录、不提交问题、不读取页面地区或内部功能标记。
 * 每次探测启动全新的无头 Chromium 与全新的未登录上下文，结束时关闭页面、上下文和浏览器进程。
 *
 * 测试分两类记录：仓库 fixtures/pages 下的离线模拟页面（隔离页面测试）与真实 Gemini 线路
 * （需接入真实节点后单独核对，见 PH19）；模拟页面结论不能替代真实页面证据。
 */

export const DEFAULT_GEMINI_TARGET_URL = 'https://gemini.google.com/';
export const DEFAULT_GEMINI_PAGE_TIMEOUT_MS = 30_000;
export const GEMINI_PROBE_TEXT = 'ProxyHub check 123';

const DEFAULT_SETTLE_MS = 2_000;
const STATIC_SETTLE_MS = 400;
const POLL_INTERVAL_MS = 100;
const BLOCKING_CONFIRM_MS = 80;
const PROMPT_STABLE_MS = 180;
const INTERACTION_GRACE_MS = 120;
const VIEWPORT = { width: 1280, height: 800 } as const;

const BASE_LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--no-first-run',
  '--no-default-browser-check',
] as const;

/** 浏览器侧禁止本地 DNS 解析外部主机，避免绕过节点代理直连。 */
const HOST_RESOLVER_RULE = 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost';

/** 仅在交互窗口内匹配发送类请求，防止把页面后台请求误当发送。 */
const SEND_LIKE_REQUEST_PATTERN = /assistant\.bard\.chat|streamgenerate|generatecontent/i;

export interface GeminiBrowserProbeOptions {
  /**
   * 该候选节点独立的本地代理监听地址，例如 http://127.0.0.1:18101。
   * 访问真实 Gemini 时必须提供；不提供时仅允许本机回环测试目标，防止意外直连。
   */
  proxyServer?: string;
  /** 目标页面地址，默认 https://gemini.google.com/（由 Google 重定向到提问界面 /app）。 */
  targetUrl?: string;
  /** 单页总超时（含浏览器启动、页面加载与交互），默认 30000ms。 */
  timeoutMs?: number;
  /** 无提问框时的稳定窗口。默认动态页 2000ms，无脚本静态页 400ms。 */
  settleMs?: number;
  /** 输入并清空的探测文本，默认 ProxyHub check 123；不允许包含换行（避免触发回车提交）。 */
  probeText?: string;
  /** 覆盖 Chromium 可执行文件路径；默认由 Playwright 解析。 */
  executablePath?: string;
  /** 追加浏览器启动参数（特殊环境或测试使用）。 */
  launchArgs?: readonly string[];
  /** 观测时钟，默认系统时间。 */
  now?: () => Date;
  /** 取消信号：归属绑定失效时触发，立即关闭浏览器并停止本次外连。 */
  signal?: AbortSignal;
}

export type GeminiProbeBlockingKind = 'restricted' | 'captcha' | 'login_intercept';

export interface GeminiProbeBlockingSignal {
  kind: GeminiProbeBlockingKind;
  /** kind 为 restricted 时给出具体受限原因，其余为 null。 */
  reason: RestrictedReason | null;
  /** 命中的可见文本片段、URL 或表单特征。 */
  phrase: string;
  source: 'visible_text' | 'url' | 'login_form';
}

export interface GeminiProbePromptCandidate {
  selector: string;
  index: number;
  tagName: string;
  visible: boolean;
  editable: boolean;
  inViewport: boolean;
  hitTestOk: boolean;
  usable: boolean;
}

export interface GeminiProbePromptEvidence {
  matchedSelector: string;
  visible: boolean;
  editable: boolean;
  inViewport: boolean;
  hitTestOk: boolean;
  focused: boolean;
  typedOk: boolean;
  clearedOk: boolean;
  stillUsableAfter: boolean;
  typedText: string | null;
  clearedText: string | null;
}

/** 模拟页面 window.__proxyhubEvents 的可选断言数据；真实 Gemini 页面没有该对象。 */
export interface GeminiProbeFixtureEvents {
  focused: number;
  inputEvents: number;
  cleared: number;
  enterPressed: number;
  sendClicked: number;
  submitted: boolean;
  lastText: string;
}

export interface GeminiProbeEvidence {
  targetUrl: string;
  finalUrl: string | null;
  httpStatus: number | null;
  title: string | null;
  visibleTextSample: string;
  blockingSignal: GeminiProbeBlockingSignal | null;
  loginFormVisible: boolean;
  promptCandidates: GeminiProbePromptCandidate[];
  prompt: GeminiProbePromptEvidence | null;
  fixtureEvents: GeminiProbeFixtureEvents | null;
  sendLikeRequests: string[];
  sent: boolean;
  requestCount: number;
  /** 探测期间观察到的请求来源（仅协议+主机+端口，不含路径、查询串或令牌）。 */
  requestOrigins: string[];
  urlUnchanged: boolean | null;
  freshContext: boolean;
  initialCookieCount: number;
  usedProxy: boolean;
  durationMs: number;
  /** 仅标记导航连接失败，不包含证书、HTTP 响应或页面内容错误。 */
  networkError?: boolean;
  browserVersion: string | null;
  error: string | null;
}

export interface GeminiProbeResult {
  verdict: WebVerdict;
  evidence: GeminiProbeEvidence;
}

interface PagePromptCandidate extends GeminiProbePromptCandidate {
  rect: {
    left: number;
    top: number;
    width: number;
    height: number;
    cx: number;
    cy: number;
  } | null;
}

interface PageSnapshot {
  readyState: string;
  dynamic: boolean;
  title: string;
  visibleText: string;
  visibleTextLength: number;
  nodeCount: number;
  loginFormVisible: boolean;
  hasPasswordInput: boolean;
  candidates: PagePromptCandidate[];
}

interface BlockingDetection {
  signal: GeminiProbeBlockingSignal;
  verdictKind: WebVerdict['kind'];
  reason: RestrictedReason | UnknownReason;
}

interface InteractionOutcome {
  focused: boolean;
  typedOk: boolean;
  clearedOk: boolean;
  typedText: string | null;
  clearedText: string | null;
  urlUnchanged: boolean;
  sent: boolean;
  sendLikeRequests: string[];
  fixtureEvents: GeminiProbeFixtureEvents | null;
}

interface AttemptOutcome extends InteractionOutcome {
  timedOut: boolean;
  canRetry: boolean;
  error: string | null;
}

// ---------- 文本与 URL 判定规则（不依赖页面地区或内部功能标记） ----------

const RESTRICTED_REGION_PATTERNS: readonly RegExp[] = [
  /\b(?:isn['’]?t|is\s+not|not)\s+(?:currently\s+|yet\s+)?(?:available|supported|accessible|offered)\s+(?:in|where)\b[^.\n]{0,80}\b(?:country|countries|region|regions|location|area)\b/i,
  /\bunavailable\s+in\s+(?:your|this|the)\s+(?:country|region|location|area)\b/i,
  /\bnot\s+(?:currently\s+)?available\s+where\s+you\s+are\b/i,
  /\b(?:country|region|location|area)\s+(?:is\s+)?not\s+(?:currently\s+)?supported\b/i,
  /无法在您?所在(?:的)?(?:国家|地区|区域)/,
  /所在(?:的)?(?:国家|地区|区域)[^\n。]{0,24}(?:无法|不支持|不受支持|不可用)/,
  /(?:该|当前|此)(?:地区|国家|区域)(?:暂)?(?:不支持|不受支持|不可用|无法使用)/,
  /(?:国家|地区|区域)(?:暂)?不受支持/,
  /(?:暂)?不支持您所在(?:的)?(?:国家|地区|区域)/,
  /在您所在(?:的)?(?:国家|地区|区域)(?:无法|不可用)/,
];

const RESTRICTED_SERVICE_PATTERNS: readonly RegExp[] = [
  /\bgemini\s+(?:is\s+)?(?:currently\s+|temporarily\s+)?unavailable\b/i,
  /\bgemini\s+(?:isn['’]?t|is\s+not)\s+(?:currently\s+|temporarily\s+)?available\b/i,
  /\bgemini\s+(?:is\s+)?temporarily\s+(?:unavailable|not available)\b/i,
  /\bservice\s+(?:is\s+)?(?:currently\s+|temporarily\s+)?unavailable\b/i,
  /\bgemini\b[^.\n。]{0,20}?(?:当前|暂时)?无法使用/,
  /(?:服务|该服务|此服务)[^\n。]{0,12}(?:当前|暂时)?(?:不可用|无法使用)/,
  /(?:当前|暂时)无法使用(?:该服务|此服务|gemini)/i,
];

const CAPTCHA_PATTERNS: readonly RegExp[] = [
  /verify\s+(?:that\s+)?you(?:'| a)?re\s+human/i,
  /i['’]?m\s+not\s+a\s+robot/i,
  /i\s+am\s+not\s+a\s+robot/i,
  /are\s+you\s+a\s+robot/i,
  /not\s+a\s+robot/i,
  /unusual\s+traffic/i,
  /suspicious\s+activity/i,
  /automated\s+queries/i,
  /captcha\s+challenge/i,
  /complete\s+(?:the\s+)?captcha/i,
  /人机验证/,
  /人机身份验证/,
  /验证您是人类/,
  /请完成(?:以下)?验证/,
  /请输入验证码/,
  /验证码/,
];

/** 页面已渲染但明确呈现加载/请求错误时，归为暂时无法确认（加载失败）。 */
const LOAD_FAILED_TEXT_PATTERNS: readonly RegExp[] = [
  /\bsomething went wrong\b/i,
  /\bthat['’]?s an error\b/i,
  /\baccess denied\b/i,
  /\btoo many requests\b/i,
  /\btry again later\b/i,
  /加载失败/,
  /出错了/,
  /请稍后重试/,
  /访问被拒绝/,
  /请求过多/,
];

const LOGIN_INTERCEPT_PATTERNS: readonly RegExp[] = [
  /\bsign[- ]?in\s+(?:is\s+)?(?:required|needed)\b/i,
  /\b(?:required|need)\s+to\s+sign[- ]?in\b/i,
  /\bsign[- ]?in\s+to\s+(?:continue|use|access|chat|ask|start|get\s+started|proceed)\b/i,
  /\bplease\s+sign[- ]?in\b/i,
  /\byou\s+(?:must|need\s+to)\s+sign[- ]?in\b/i,
  /\blog[- ]?in\s+(?:is\s+)?(?:required|needed)\b/i,
  /\blog[- ]?in\s+to\s+(?:continue|use|access|proceed)\b/i,
  /\bplease\s+log[- ]?in\b/i,
  /\brequired\s+to\s+log[- ]?in\b/i,
  /请先登录/,
  /请登录后(?:继续|使用)/,
  /登录后(?:继续|使用)/,
  /登录(?:以|才能|方可)(?:继续|使用)/,
  /需要登录(?:后)?/,
  /必须先登录/,
];

function firstMatch(text: string, patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return collapseWhitespace(match[0]).slice(0, 160);
  }
  return null;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function detectTextBlocking(visibleText: string): BlockingDetection | null {
  const regionPhrase = firstMatch(visibleText, RESTRICTED_REGION_PATTERNS);
  if (regionPhrase) {
    return {
      signal: { kind: 'restricted', reason: 'region_unsupported', phrase: regionPhrase, source: 'visible_text' },
      verdictKind: 'restricted',
      reason: 'region_unsupported',
    };
  }

  const servicePhrase = firstMatch(visibleText, RESTRICTED_SERVICE_PATTERNS);
  if (servicePhrase) {
    return {
      signal: { kind: 'restricted', reason: 'service_unavailable', phrase: servicePhrase, source: 'visible_text' },
      verdictKind: 'restricted',
      reason: 'service_unavailable',
    };
  }

  const captchaPhrase = firstMatch(visibleText, CAPTCHA_PATTERNS);
  if (captchaPhrase) {
    return {
      signal: { kind: 'captcha', reason: null, phrase: captchaPhrase, source: 'visible_text' },
      verdictKind: 'unknown',
      reason: 'captcha',
    };
  }

  const loginPhrase = firstMatch(visibleText, LOGIN_INTERCEPT_PATTERNS);
  if (loginPhrase) {
    return {
      signal: { kind: 'login_intercept', reason: null, phrase: loginPhrase, source: 'visible_text' },
      verdictKind: 'unknown',
      reason: 'login_intercept',
    };
  }

  return null;
}

function detectUrlBlocking(finalUrl: string | null): BlockingDetection | null {
  if (!finalUrl) return null;
  let url: URL;
  try {
    url = new URL(finalUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const pathname = url.pathname.toLowerCase();

  if (
    host.startsWith('accounts.google.') ||
    ((host === 'google.com' || host === 'www.google.com') && /^\/(?:servicelogin|signin|v3\/signin)/.test(pathname))
  ) {
    return {
      signal: { kind: 'login_intercept', reason: null, phrase: `${host}${url.pathname}`, source: 'url' },
      verdictKind: 'unknown',
      reason: 'login_intercept',
    };
  }
  if ((host === 'google.com' || host === 'www.google.com') && pathname.startsWith('/sorry')) {
    return {
      signal: { kind: 'captcha', reason: null, phrase: `${host}${url.pathname}`, source: 'url' },
      verdictKind: 'unknown',
      reason: 'captcha',
    };
  }
  return null;
}

function detectExplicitBlocking(visibleText: string, finalUrl: string | null): BlockingDetection | null {
  return detectTextBlocking(visibleText) ?? detectUrlBlocking(finalUrl);
}

function detectLoginFormBlocking(snapshot: PageSnapshot): BlockingDetection | null {
  if (!snapshot.loginFormVisible) return null;
  const mentionsLogin = /sign\s*in|log\s*in|登录/i.test(`${snapshot.title}\n${snapshot.visibleText}`);
  if (!snapshot.hasPasswordInput && !mentionsLogin) return null;
  return {
    signal: {
      kind: 'login_intercept',
      reason: null,
      phrase: snapshot.hasPasswordInput ? 'password_input' : 'login_form',
      source: 'login_form',
    },
    verdictKind: 'unknown',
    reason: 'login_intercept',
  };
}

// ---------- 浏览器内检查脚本（在页面上下文执行，不引用外部变量） ----------

function inspectPageInBrowser(): PageSnapshot {
  const SELECTORS = [
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    '[contenteditable="true"][aria-label*="prompt" i]',
    'textarea[aria-label*="prompt" i]',
    'textarea[placeholder*="Ask Gemini" i]',
    'input[type="text"][aria-label*="prompt" i]',
  ];
  const MAX_CANDIDATES = 8;

  const isVisible = (el: Element): boolean => {
    if (!el.isConnected) return false;
    if (el.closest('[inert]')) return false;
    let node: Element | null = el;
    while (node) {
      if (node.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(node);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        Number.parseFloat(style.opacity || '1') === 0
      ) {
        return false;
      }
      node = node.parentElement;
    }
    return true;
  };

  const isEditable = (el: Element): boolean => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'input') {
      const control = el as HTMLTextAreaElement | HTMLInputElement;
      if (control.disabled || control.readOnly) return false;
      if (tag === 'input') {
        const type = (el.getAttribute('type') ?? 'text').toLowerCase();
        if (!['', 'text', 'search'].includes(type)) return false;
      }
      return el.closest('[inert]') === null;
    }
    const contentEditable = el.getAttribute('contenteditable');
    if (contentEditable === null || contentEditable.toLowerCase() === 'false') return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;
    if (el.getAttribute('aria-readonly') === 'true') return false;
    return el.closest('[inert]') === null;
  };

  const checkRect = (el: Element) => {
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const inViewport =
      rect.width >= 8 &&
      rect.height >= 8 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth &&
      cx > 0 &&
      cy > 0 &&
      cx < window.innerWidth &&
      cy < window.innerHeight;
    let hitTestOk = false;
    if (inViewport) {
      const hit = document.elementFromPoint(cx, cy);
      hitTestOk = !!hit && (hit === el || el.contains(hit));
    }
    return {
      inViewport,
      hitTestOk,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height, cx, cy },
    };
  };

  const seen = new Set<Element>();
  const candidates: PagePromptCandidate[] = [];
  for (const selector of SELECTORS) {
    let matches: NodeListOf<Element>;
    try {
      matches = document.querySelectorAll(selector);
    } catch {
      continue;
    }
    for (let index = 0; index < matches.length && index < MAX_CANDIDATES; index += 1) {
      const el = matches[index];
      if (!el || seen.has(el)) continue;
      seen.add(el);
      const visible = isVisible(el);
      const editable = visible && isEditable(el);
      const geometry = visible ? checkRect(el) : { inViewport: false, hitTestOk: false, rect: null };
      candidates.push({
        selector,
        index,
        tagName: el.tagName.toLowerCase(),
        visible,
        editable,
        inViewport: geometry.inViewport,
        hitTestOk: geometry.hitTestOk,
        usable: visible && editable && geometry.inViewport && geometry.hitTestOk,
        rect: geometry.rect,
      });
      if (candidates.length >= MAX_CANDIDATES) break;
    }
    if (candidates.length >= MAX_CANDIDATES) break;
  }

  const isDisplayed = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    return isVisible(el) && rect.width >= 4 && rect.height >= 4;
  };
  const emailInputVisible = Array.from(
    document.querySelectorAll('input[type="email"], input[autocomplete="username"], input[name="identifier"]'),
  ).some(isDisplayed);
  const passwordInputVisible = Array.from(document.querySelectorAll('input[type="password"]')).some(isDisplayed);

  const body = document.body;
  // 只用 innerText 读取渲染后的可见文本；不能回退到 textContent，否则会误读 script/template 等不可见内容。
  const rawText = body && typeof body.innerText === 'string' ? body.innerText : '';
  const MAX_TEXT = 50_000;
  const visibleText = rawText.length > MAX_TEXT ? rawText.slice(0, MAX_TEXT) : rawText;

  return {
    readyState: document.readyState,
    dynamic: document.scripts.length > 0 ||
      document.querySelector('iframe, meta[http-equiv="refresh" i], [onload], [onerror]') !== null,
    title: document.title ?? '',
    visibleText,
    visibleTextLength: rawText.length,
    nodeCount: document.querySelectorAll('*').length,
    loginFormVisible: emailInputVisible || passwordInputVisible,
    hasPasswordInput: passwordInputVisible,
    candidates,
  };
}

function readPromptValueInBrowser(el: Element): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value;
  return el.textContent ?? '';
}

function isPromptFocusedInBrowser(el: Element): boolean {
  const active = document.activeElement;
  return active !== null && (active === el || el.contains(active));
}

function readFixtureEventsInBrowser(): GeminiProbeFixtureEvents | null {
  const candidate = (globalThis as { __proxyhubEvents?: unknown }).__proxyhubEvents;
  if (!candidate || typeof candidate !== 'object') return null;
  const events = candidate as Record<string, unknown>;
  const toCount = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  return {
    focused: toCount(events.focused),
    inputEvents: toCount(events.inputEvents),
    cleared: toCount(events.cleared),
    enterPressed: toCount(events.enterPressed),
    sendClicked: toCount(events.sendClicked),
    submitted: events.submitted === true,
    lastText: typeof events.lastText === 'string' ? events.lastText : '',
  };
}

function promptStillConnectedInBrowser(el: Element): boolean {
  if (!el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  return rect.width >= 8 && rect.height >= 8 && el.closest('[inert]') === null;
}

// ---------- 工具函数 ----------

const DEADLINE_TIMEOUT = Symbol('deadline-timeout');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 让可能因页面主线程卡死而永不返回的 Playwright 调用也受单页超时约束。 */
function withDeadline<T>(operation: Promise<T>, deadline: number): Promise<T | typeof DEADLINE_TIMEOUT> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    operation.then(
      () => undefined,
      () => undefined,
    );
    return Promise.resolve(DEADLINE_TIMEOUT);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(DEADLINE_TIMEOUT), remaining);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** 关闭资源时限制等待时间，避免异常页面拖住返回。 */
async function closeWithTimeout(operation: () => Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      operation(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    // 关闭失败不覆盖判定结果
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/** 证据中只保留来源与路径，去掉可能含令牌或参数的查询串。 */
function sanitizeUrlForEvidence(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return rawUrl.split('?')[0] ?? rawUrl;
  }
}

function requestOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return 'unknown';
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function validateOptions(input: {
  targetUrl: string;
  proxyServer: string | undefined;
  timeoutMs: number;
  settleMs: number;
  probeText: string;
}): URL {
  let target: URL;
  try {
    target = new URL(input.targetUrl);
  } catch {
    throw new Error(`探测目标地址无效：${input.targetUrl}`);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`探测目标地址仅支持 http/https：${input.targetUrl}`);
  }
  if (!input.proxyServer && !isLoopbackHostname(target.hostname)) {
    throw new Error('未提供节点代理地址时仅允许本机回环测试目标，禁止直连外部站点');
  }
  if (input.proxyServer) {
    let proxy: URL;
    try {
      proxy = new URL(input.proxyServer);
    } catch {
      throw new Error('节点代理地址无效：需为 http/https/socks5 地址');
    }
    if (!['http:', 'https:', 'socks5:'].includes(proxy.protocol)) {
      throw new Error(`节点代理地址仅支持 http/https/socks5：${proxy.protocol}`);
    }
  }
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
    throw new Error('单页超时需为正数毫秒');
  }
  if (!Number.isFinite(input.settleMs) || input.settleMs < 0) {
    throw new Error('页面稳定等待窗口不能为负数');
  }
  if (input.probeText.length === 0) {
    throw new Error('探测文本不能为空');
  }
  if (/[\r\n]/.test(input.probeText)) {
    throw new Error('探测文本不能包含换行，避免触发回车提交');
  }
  return target;
}

function classifyNavigationError(error: unknown): UnknownReason {
  const message = errorMessage(error);
  if (/TimeoutError|timed?\s*out|timeout\s+\d+ms\s+exceeded|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/i.test(message)) {
    return 'timeout';
  }
  return 'load_failed';
}

function snapshotSignature(snapshot: PageSnapshot): string {
  const candidates = snapshot.candidates
    .map((candidate) => {
      const rect = candidate.rect
        ? `${Math.round(candidate.rect.cx)},${Math.round(candidate.rect.cy)},${Math.round(candidate.rect.width)},${Math.round(candidate.rect.height)}`
        : '-';
      return `${candidate.selector}#${candidate.index}:${candidate.usable ? 1 : 0}:${rect}`;
    })
    .join('|');
  return [
    snapshot.readyState,
    snapshot.nodeCount,
    snapshot.visibleTextLength,
    snapshot.visibleText.slice(0, 500),
    snapshot.loginFormVisible ? '1' : '0',
    candidates,
  ].join('\u0001');
}

function rectClose(a: PagePromptCandidate['rect'], b: PagePromptCandidate['rect']): boolean {
  if (!a || !b) return false;
  return (
    Math.abs(a.left - b.left) <= 1.5 &&
    Math.abs(a.top - b.top) <= 1.5 &&
    Math.abs(a.width - b.width) <= 1.5 &&
    Math.abs(a.height - b.height) <= 1.5
  );
}

function cleanClearedText(text: string): string {
  return text.replace(/[\s​‌‍﻿]/g, '');
}

function buildLaunchArgs(options: GeminiBrowserProbeOptions): string[] {
  const args: string[] = [...BASE_LAUNCH_ARGS, `--host-resolver-rules=${HOST_RESOLVER_RULE}`];
  if (options.proxyServer) {
    // 让回环测试目标也走指定代理，便于验证节点绑定；真实目标域名同样只经该代理访问。
    args.push('--proxy-bypass-list=<-loopback>');
  }
  if (options.launchArgs) args.push(...options.launchArgs);
  return args;
}

// ---------- 交互尝试 ----------

interface AttemptContext {
  page: Page;
  candidate: PagePromptCandidate;
  probeText: string;
  deadline: number;
  urlBefore: string;
  setInteractionActive: (active: boolean) => void;
  collectSendLikeRequests: () => string[];
  resetSendLikeRequests: () => void;
}

async function readPromptValue(handle: ElementHandle<Element>): Promise<string> {
  return handle.evaluate(readPromptValueInBrowser);
}

async function attemptPromptInteraction(ctx: AttemptContext): Promise<AttemptOutcome> {
  const { page, candidate, probeText, deadline, urlBefore } = ctx;
  const baseOutcome: AttemptOutcome = {
    focused: false,
    typedOk: false,
    clearedOk: false,
    typedText: null,
    clearedText: null,
    urlUnchanged: true,
    sent: false,
    sendLikeRequests: [],
    fixtureEvents: null,
    timedOut: false,
    canRetry: false,
    error: null,
  };

  if (!candidate.rect) return baseOutcome;
  if (Date.now() >= deadline) return { ...baseOutcome, timedOut: true };

  let handle: ElementHandle<Element> | null = null;
  let focused = false;
  let typedOk = false;
  let clearedOk = false;
  let typedText: string | null = null;
  let clearedText: string | null = null;
  try {
    const locator = page.locator(candidate.selector).nth(candidate.index);
    handle = await locator.elementHandle({ timeout: Math.max(100, Math.min(1_000, deadline - Date.now())) });
    if (!handle) {
      return { ...baseOutcome, canRetry: true, error: '未找到候选提问框元素' };
    }

    const box = await handle.boundingBox();
    if (
      !box ||
      Math.abs(box.x + box.width / 2 - candidate.rect.cx) > 2 ||
      Math.abs(box.y + box.height / 2 - candidate.rect.cy) > 2
    ) {
      return { ...baseOutcome, canRetry: true, error: '提问框位置已变化' };
    }
    if (Date.now() >= deadline) return { ...baseOutcome, timedOut: true };

    ctx.resetSendLikeRequests();
    ctx.setInteractionActive(true);
    try {
      // 真实点击聚焦；不点击发送按钮、不按回车。
      await page.mouse.click(candidate.rect.cx, candidate.rect.cy);

      focused = false;
      const focusDeadline = Math.min(deadline, Date.now() + 500);
      while (true) {
        focused = await handle.evaluate(isPromptFocusedInBrowser);
        if (focused || Date.now() >= focusDeadline) break;
        await sleep(40);
      }
      if (!focused) {
        const timedOut = Date.now() >= deadline;
        return { ...baseOutcome, focused: false, timedOut, canRetry: !timedOut, error: '提问框未获得焦点' };
      }
      if (Date.now() >= deadline) return { ...baseOutcome, focused, timedOut: true };

      await page.keyboard.type(probeText);
      typedText = await readPromptValue(handle);
      typedOk = typedText === probeText;

      const primaryShortcut = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
      const fallbackShortcut = process.platform === 'darwin' ? 'Control+A' : 'Meta+A';
      await page.keyboard.press(primaryShortcut);
      await page.keyboard.press('Backspace');
      clearedText = await readPromptValue(handle);
      if (cleanClearedText(clearedText) !== '') {
        await page.keyboard.press(fallbackShortcut);
        await page.keyboard.press('Backspace');
        clearedText = await readPromptValue(handle);
      }
      clearedOk = cleanClearedText(clearedText) === '';

      // 留出短暂窗口，观察交互期间是否出现发送类请求。
      await sleep(Math.min(INTERACTION_GRACE_MS, Math.max(0, deadline - Date.now())));
    } finally {
      ctx.setInteractionActive(false);
    }

    const sendLikeRequests = ctx.collectSendLikeRequests();
    const fixtureEvents = await page.evaluate(readFixtureEventsInBrowser);
    const stillConnected = await handle.evaluate(promptStillConnectedInBrowser);
    const urlUnchanged = page.url() === urlBefore;
    const fixtureSent =
      fixtureEvents !== null &&
      (fixtureEvents.enterPressed > 0 || fixtureEvents.sendClicked > 0 || fixtureEvents.submitted);
    const sent = sendLikeRequests.length > 0 || fixtureSent;
    const timedOut = Date.now() >= deadline;

    return {
      focused: true,
      typedOk,
      clearedOk,
      typedText,
      clearedText,
      urlUnchanged,
      sent,
      sendLikeRequests,
      fixtureEvents,
      timedOut,
      canRetry: clearedOk && !sent && urlUnchanged && stillConnected && !timedOut,
      error: stillConnected ? null : '交互后提问框不可用',
    };
  } catch (error) {
    ctx.setInteractionActive(false);
    return {
      ...baseOutcome,
      focused,
      typedOk,
      clearedOk,
      typedText,
      clearedText,
      timedOut: Date.now() >= deadline,
      canRetry: false,
      error: `交互失败：${errorMessage(error)}`,
    };
  } finally {
    try {
      await handle?.dispose();
    } catch {
      // 忽略句柄释放失败
    }
  }
}

// ---------- 主探测函数 ----------

/**
 * 通过指定节点代理在独立未登录浏览器环境中检测 Gemini 提问界面是否可用。
 *
 * 判定优先级：
 * 1. 页面明确提示地区不受支持或服务不可用 → restricted（即使残留被遮挡的输入框）；
 * 2. 验证码 / 登录拦截 → unknown（captcha / login_intercept）；
 * 3. 提问框真实渲染且可见、可编辑、可聚焦、可输入、可清空、未发送 → accessible；
 * 4. 超时 / 加载失败 / 空白页 / 无法识别提问界面 → unknown，并标明具体原因。
 *
 * 浏览器启动等基础设施异常会直接抛出；页面加载与目标站问题会转换为三类判定结果。
 */
export async function probeGeminiPrompt(
  options: GeminiBrowserProbeOptions = {},
): Promise<GeminiProbeResult> {
  const targetUrl = options.targetUrl ?? DEFAULT_GEMINI_TARGET_URL;
  const proxyServer = options.proxyServer?.trim() || undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_PAGE_TIMEOUT_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const probeText = options.probeText ?? GEMINI_PROBE_TEXT;
  const now = options.now ?? (() => new Date());

  validateOptions({ targetUrl, proxyServer, timeoutMs, settleMs, probeText });

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const evidence: GeminiProbeEvidence = {
    targetUrl,
    finalUrl: null,
    httpStatus: null,
    title: null,
    visibleTextSample: '',
    blockingSignal: null,
    loginFormVisible: false,
    promptCandidates: [],
    prompt: null,
    fixtureEvents: null,
    sendLikeRequests: [],
    sent: false,
    requestCount: 0,
    requestOrigins: [],
    urlUnchanged: null,
    freshContext: false,
    initialCookieCount: 0,
    usedProxy: Boolean(proxyServer),
    durationMs: 0,
    browserVersion: null,
    error: null,
  };

  let requestCount = 0;
  const requestOrigins = new Set<string>();

  const finish = (
    kind: WebVerdict['kind'],
    reason: RestrictedReason | UnknownReason | null,
  ): GeminiProbeResult => {
    evidence.durationMs = Date.now() - startedAt;
    evidence.requestCount = requestCount;
    evidence.requestOrigins = [...requestOrigins].sort();
    const verdict: WebVerdict = { kind, reason, observedAt: now().toISOString() };
    return { verdict, evidence };
  };

  const finishFromDetection = (detection: BlockingDetection): GeminiProbeResult => {
    evidence.blockingSignal = detection.signal;
    return finish(detection.verdictKind, detection.reason);
  };

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  const signal = options.signal;
  const onAbort = (): void => {
    void browser?.close().catch(() => undefined);
  };
  if (signal?.aborted) {
    evidence.error = '探测已取消';
    return finish('unknown', 'load_failed');
  }
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const launchOptions: Parameters<typeof chromium.launch>[0] = {
      headless: true,
      args: buildLaunchArgs({ ...options, proxyServer }),
      timeout: Math.max(1, deadline - Date.now()),
    };
    if (options.executablePath) launchOptions.executablePath = options.executablePath;
    if (proxyServer) launchOptions.proxy = { server: proxyServer };

    try {
      browser = await chromium.launch(launchOptions);
    } catch (error) {
      if (classifyNavigationError(error) === 'timeout') {
        evidence.error = errorMessage(error).slice(0, 500);
        return finish('unknown', 'timeout');
      }
      throw error;
    }
    evidence.browserVersion = browser.version();
    if (signal?.aborted) {
      evidence.error = '探测已取消';
      return finish('unknown', 'load_failed');
    }

    context = await browser.newContext({
      viewport: { ...VIEWPORT },
      locale: 'en-US',
    });
    const initialCookies = await context.cookies();
    evidence.freshContext = initialCookies.length === 0;
    evidence.initialCookieCount = initialCookies.length;

    page = await context.newPage();

    let interactionActive = false;
    const sendLikeRequests = new Set<string>();
    const activeRequests = new Set<Request>();
    const onRequest = (request: Request): void => {
      activeRequests.add(request);
      requestCount += 1;
      requestOrigins.add(requestOrigin(request.url()));
      if (interactionActive && SEND_LIKE_REQUEST_PATTERN.test(request.url())) {
        sendLikeRequests.add(sanitizeUrlForEvidence(request.url()));
      }
    };
    const onRequestDone = (request: Request): void => {
      activeRequests.delete(request);
    };
    page.on('request', onRequest);
    page.on('requestfinished', onRequestDone);
    page.on('requestfailed', onRequestDone);

    // 导航：超时归 timeout，其余连接/解析错误归 load_failed。
    let response: Awaited<ReturnType<Page['goto']>> = null;
    try {
      response = await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: Math.max(1, deadline - Date.now()),
      });
    } catch (error) {
      evidence.error = errorMessage(error).slice(0, 500);
      evidence.finalUrl = null;
      evidence.networkError = /net::ERR_(?:CONNECTION_(?:CLOSED|RESET|REFUSED|FAILED)|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|NETWORK_CHANGED|EMPTY_RESPONSE)\b/.test(evidence.error);
      return finish('unknown', classifyNavigationError(error));
    }

    evidence.httpStatus = response?.status() ?? null;
    evidence.finalUrl = page.url();

    let lastSignature = '';
    let lastChangeAt = Date.now();
    let pendingBlocking: { key: string; at: number } | null = null;
    let prevUsable: { selector: string; index: number; rect: NonNullable<PagePromptCandidate['rect']>; at: number } | null = null;
    let interactionAttempts = 0;
    let dynamic = false;

    while (true) {
      if (signal?.aborted) return finish('unknown', 'load_failed');
      if (Date.now() >= deadline) return finish('unknown', 'timeout');

      let snapshot: PageSnapshot;
      try {
        const snapshotOrTimeout = await withDeadline(page.evaluate(inspectPageInBrowser), deadline);
        if (snapshotOrTimeout === DEADLINE_TIMEOUT) return finish('unknown', 'timeout');
        snapshot = snapshotOrTimeout;
      } catch (error) {
        if (Date.now() >= deadline) return finish('unknown', 'timeout');
        evidence.error = errorMessage(error).slice(0, 500);
        return finish('unknown', 'load_failed');
      }

      dynamic ||= snapshot.dynamic;
      const currentUrl = page.url();
      evidence.finalUrl = currentUrl;
      evidence.title = snapshot.title;
      evidence.visibleTextSample = collapseWhitespace(snapshot.visibleText).slice(0, 400);
      evidence.loginFormVisible = snapshot.loginFormVisible;
      evidence.promptCandidates = snapshot.candidates.slice(0, 8).map((candidate) => ({
        selector: candidate.selector,
        index: candidate.index,
        tagName: candidate.tagName,
        visible: candidate.visible,
        editable: candidate.editable,
        inViewport: candidate.inViewport,
        hitTestOk: candidate.hitTestOk,
        usable: candidate.usable,
      }));

      // 1. 明确阻断提示优先于输入框（包括被遮罩/ inert 的残留输入框）。
      const explicitBlocking = detectExplicitBlocking(snapshot.visibleText, currentUrl);
      if (explicitBlocking) {
        prevUsable = null;
        const key = `${explicitBlocking.signal.kind}|${explicitBlocking.signal.reason ?? ''}|${explicitBlocking.signal.phrase}`;
        if (pendingBlocking && pendingBlocking.key === key && Date.now() - pendingBlocking.at >= BLOCKING_CONFIRM_MS) {
          return finishFromDetection(explicitBlocking);
        }
        if (!pendingBlocking || pendingBlocking.key !== key) {
          pendingBlocking = { key, at: Date.now() };
        }
        await sleep(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())));
        continue;
      }
      pendingBlocking = null;

      // HTTP 错误响应（无明确受限提示）按加载失败处理。
      if (evidence.httpStatus !== null && evidence.httpStatus >= 400) {
        return finish('unknown', 'load_failed');
      }

      // 2. 寻找可用的提问框；页面需可识别为 Gemini（标题或可见文本含 Gemini），
      //    避免把无关页面上的普通 contenteditable 误判为提问界面。
      const pageLooksLikeGemini = /\bgemini\b/i.test(`${snapshot.title}\n${snapshot.visibleText}`);
      const usable =
        (pageLooksLikeGemini
          ? snapshot.candidates.find((candidate) => candidate.usable && candidate.rect)
          : undefined) ?? null;
      let nextPollMs = POLL_INTERVAL_MS;
      if (usable && usable.rect) {
        lastSignature = '';
        const nowAt = Date.now();
        const sameElement =
          prevUsable !== null && prevUsable.selector === usable.selector && prevUsable.index === usable.index;
        if (sameElement && prevUsable && rectClose(prevUsable.rect, usable.rect) && nowAt - prevUsable.at >= PROMPT_STABLE_MS) {
          interactionAttempts += 1;
          prevUsable = null;

          let attempt: AttemptOutcome;
          try {
            const attemptOrTimeout = await withDeadline(
              attemptPromptInteraction({
                page,
                candidate: usable,
                probeText,
                deadline,
                urlBefore: currentUrl,
                setInteractionActive: (active) => {
                  interactionActive = active;
                },
                collectSendLikeRequests: () => [...sendLikeRequests],
                resetSendLikeRequests: () => sendLikeRequests.clear(),
              }),
              deadline,
            );
            if (attemptOrTimeout === DEADLINE_TIMEOUT) return finish('unknown', 'timeout');
            attempt = attemptOrTimeout;
          } catch (error) {
            if (Date.now() >= deadline) return finish('unknown', 'timeout');
            evidence.error = errorMessage(error).slice(0, 500);
            return finish('unknown', 'load_failed');
          }

          evidence.fixtureEvents = attempt.fixtureEvents;
          evidence.sendLikeRequests = attempt.sendLikeRequests;
          evidence.sent = attempt.sent;
          evidence.urlUnchanged = attempt.urlUnchanged;
          if (attempt.error) evidence.error = attempt.error.slice(0, 500);

          const promptEvidence: GeminiProbePromptEvidence = {
            matchedSelector: usable.selector,
            visible: usable.visible,
            editable: usable.editable,
            inViewport: usable.inViewport,
            hitTestOk: usable.hitTestOk,
            focused: attempt.focused,
            typedOk: attempt.typedOk,
            clearedOk: attempt.clearedOk,
            stillUsableAfter: false,
            typedText: attempt.typedText,
            clearedText: attempt.clearedText,
          };
          evidence.prompt = promptEvidence;

          if (attempt.timedOut) return finish('unknown', 'timeout');

          // 交互后再次检查：明确阻断提示仍最优先；提问框须仍然可用。
          let postSnapshot: PageSnapshot | null = null;
          try {
            const postOrTimeout = await withDeadline(page.evaluate(inspectPageInBrowser), deadline);
            if (postOrTimeout === DEADLINE_TIMEOUT) return finish('unknown', 'timeout');
            postSnapshot = postOrTimeout;
          } catch (error) {
            if (Date.now() >= deadline) return finish('unknown', 'timeout');
            evidence.error = errorMessage(error).slice(0, 500);
            return finish('unknown', 'load_failed');
          }
          const postUrl = page.url();
          evidence.finalUrl = postUrl;
          evidence.title = postSnapshot.title;
          evidence.visibleTextSample = collapseWhitespace(postSnapshot.visibleText).slice(0, 400);
          const postBlocking = detectExplicitBlocking(postSnapshot.visibleText, postUrl);
          if (postBlocking) return finishFromDetection(postBlocking);
          promptEvidence.stillUsableAfter = postSnapshot.candidates.some((candidate) => candidate.usable);

          const success =
            attempt.focused &&
            attempt.typedOk &&
            attempt.clearedOk &&
            attempt.urlUnchanged &&
            !attempt.sent &&
            promptEvidence.stillUsableAfter;
          if (success) {
            evidence.error = null;
            return finish('accessible', null);
          }

          if (!attempt.canRetry || interactionAttempts >= 2) {
            return finish('unknown', 'unrecognized_question_ui');
          }
          await sleep(120);
          continue;
        }

        if (!sameElement || !prevUsable || !rectClose(prevUsable.rect, usable.rect)) {
          prevUsable = { selector: usable.selector, index: usable.index, rect: usable.rect, at: Date.now() };
        }
        // 保持完整稳定窗口，到期即复查，不再额外等待一个完整轮询周期。
        nextPollMs = Math.min(POLL_INTERVAL_MS, PROMPT_STABLE_MS - (nowAt - prevUsable.at));
      } else {
        prevUsable = null;
      }

      // 3. 页面稳定且没有可用提问框/阻断提示时，按静态特征归类。
      if (!usable) {
        const signature = snapshotSignature(snapshot);
        if (signature !== lastSignature) {
          lastSignature = signature;
          lastChangeAt = Date.now();
        }
        // 含脚本的页面可能在网络空闲后延迟挂载输入框，保留原窗口。
        const stableMs = options.settleMs ?? (dynamic ? DEFAULT_SETTLE_MS : STATIC_SETTLE_MS);
        const settled =
          snapshot.readyState === 'complete' &&
          activeRequests.size === 0 &&
          Date.now() - lastChangeAt >= stableMs;
        if (settled) {
          const loginForm = detectLoginFormBlocking(snapshot);
          if (loginForm) return finishFromDetection(loginForm);

          if (snapshot.visibleText.trim() === '') {
            return finish('unknown', 'blank_page');
          }
          if (firstMatch(snapshot.visibleText, LOAD_FAILED_TEXT_PATTERNS)) {
            return finish('unknown', 'load_failed');
          }
          return finish('unknown', 'unrecognized_question_ui');
        }
      }

      await sleep(Math.max(1, Math.min(nextPollMs, deadline - Date.now())));
    }
  } catch (error) {
    if (signal?.aborted) {
      evidence.error = '探测已取消';
      return finish('unknown', 'load_failed');
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (page && !page.isClosed()) {
      await closeWithTimeout(() => page!.close(), 500);
    }
    if (context) {
      await closeWithTimeout(() => context!.close(), 500);
    }
    if (browser) {
      await closeWithTimeout(() => browser!.close(), 5_000);
    }
  }
}
