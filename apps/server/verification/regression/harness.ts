// PH28 回归验证基础设施：隔离实例（真实 Fastify + SQLite + 发布/链接服务）、
// 本地 HTTPS 反向代理（可信基址用于 Secure Cookie 与订阅链接）、受控执行器/订阅源、
// Playwright 浏览器与页面测量工具。仅用于本地隔离验证，不访问外网。
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

import { buildApp } from '../../src/app.ts';
import { hashPassword } from '../../src/auth/index.ts';
import type { TaskExecutor } from '../../src/scheduling/index.ts';
import {
  createControlledExecutor,
  createFetchStub,
  type NodeBehavior,
} from '../../test/helpers/flow-test-helpers.ts';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '../../../..');
export const webDir = path.join(repoRoot, 'apps/web/dist');
export const fixturesDir = path.join(repoRoot, 'fixtures');
export const screenshotsDir = path.join(here, 'screenshots');

const requireWeb = createRequire(path.join(repoRoot, 'apps/web/package.json'));
const playwright = requireWeb('@playwright/test') as {
  chromium: { launch(options?: Record<string, unknown>): Promise<any> };
};

export const ADMIN_PASSWORD = 'ph28-regression-admin-1';
export const NEW_PASSWORD = 'ph28-regression-admin-2';
export const SOURCE_A_URL = 'https://a.sources.test/sub.yaml';
export const SOURCE_B_URL = 'https://b.sources.test/sub.yaml';

export const SOURCE_A_YAML = `proxies:
- name: 东京 01
  type: ss
  server: edge-a1.example.com
  port: 21001
  cipher: aes-128-gcm
  password: fixture-a1
- name: 大阪 02
  type: ss
  server: edge-a2.example.com
  port: 21002
  cipher: aes-128-gcm
  password: fixture-a2
- name: 东京 03
  type: ss
  server: edge-a3.example.com
  port: 21003
  cipher: aes-128-gcm
  password: fixture-a3
- name: 东京 04
  type: ss
  server: edge-a4.example.com
  port: 21004
  cipher: aes-128-gcm
  password: fixture-a4
- name: 大阪 05
  type: ss
  server: edge-a5.example.com
  port: 21005
  cipher: aes-128-gcm
  password: fixture-a5
- name: 东京 06
  type: ss
  server: edge-a6.example.com
  port: 21006
  cipher: aes-128-gcm
  password: fixture-a6
- name: 东京 07
  type: ss
  server: edge-a7.example.com
  port: 21007
  cipher: aes-128-gcm
  password: fixture-a7
- name: 受限 08
  type: ss
  server: edge-a8.example.com
  port: 21008
  cipher: aes-128-gcm
  password: fixture-a8
`;

export const SOURCE_B_YAML = `proxies:
- name: 狮城 01
  type: ss
  server: edge-b1.example.com
  port: 22001
  cipher: aes-128-gcm
  password: fixture-b1
- name: 狮城 02
  type: ss
  server: edge-b2.example.com
  port: 22002
  cipher: aes-128-gcm
  password: fixture-b2
- name: 狮城 03
  type: ss
  server: edge-b3.example.com
  port: 22003
  cipher: aes-128-gcm
  password: fixture-b3
- name: 狮城 04
  type: ss
  server: edge-b4.example.com
  port: 22004
  cipher: aes-128-gcm
  password: fixture-b4
- name: 狮城 05
  type: ss
  server: edge-b5.example.com
  port: 22005
  cipher: aes-128-gcm
  password: fixture-b5
- name: 共用东京
  type: ss
  server: edge-b6.example.com
  port: 22006
  cipher: aes-128-gcm
  password: fixture-b6
- name: 西雅图 01
  type: ss
  server: edge-b7.example.com
  port: 22007
  cipher: aes-128-gcm
  password: fixture-b7
`;

export const BEHAVIORS: Record<string, NodeBehavior> = {
  '东京 01': { kind: 'accessible', egressIp: '203.0.113.11', regionCode: 'jp', latencyMs: 41 },
  '大阪 02': { kind: 'accessible', egressIp: '203.0.113.12', regionCode: 'jp', latencyMs: 53 },
  '东京 03': { kind: 'accessible', egressIp: '203.0.113.13', regionCode: 'jp', latencyMs: 58 },
  '东京 04': { kind: 'accessible', egressIp: '203.0.113.14', regionCode: 'jp', latencyMs: 64 },
  '大阪 05': { kind: 'accessible', egressIp: '203.0.113.15', regionCode: 'jp', latencyMs: 79 },
  '东京 06': { kind: 'accessible', egressIp: '203.0.113.16', regionCode: 'jp', latencyMs: 90 },
  '东京 07': { kind: 'accessible', egressIp: '203.0.113.17', regionCode: 'jp', latencyMs: 100 },
  '受限 08': { kind: 'restricted', egressIp: '203.0.113.18', regionCode: 'jp', latencyMs: 30 },
  '狮城 01': { kind: 'accessible', egressIp: '203.0.113.21', regionCode: 'sg', latencyMs: 62 },
  '狮城 02': { kind: 'accessible', egressIp: '203.0.113.22', regionCode: 'sg', latencyMs: 65 },
  '狮城 03': { kind: 'accessible', egressIp: '203.0.113.23', regionCode: 'sg', latencyMs: 72 },
  '狮城 04': { kind: 'accessible', egressIp: '203.0.113.24', regionCode: 'sg', latencyMs: 74 },
  '狮城 05': { kind: 'accessible', egressIp: '203.0.113.25', regionCode: 'sg', latencyMs: 87 },
  '共用东京': { kind: 'accessible', egressIp: '203.0.113.11', regionCode: 'jp', latencyMs: 50 },
  '西雅图 01': { kind: 'accessible', egressIp: '203.0.113.31', regionCode: 'us', latencyMs: 135 },
};

export interface Check {
  id: string;
  group: string;
  name: string;
  classification: 'real-instance' | 'mock-demo';
  passed: boolean;
  expected: unknown;
  actual: unknown;
  evidence?: string[];
}

export class Collector {
  readonly checks: Check[] = [];
  readonly screenshots: string[] = [];

  record(
    id: string,
    group: string,
    name: string,
    classification: Check['classification'],
    expected: unknown,
    actual: unknown,
    evidence?: string[],
    compare: (expected: unknown, actual: unknown) => boolean = (e, a) =>
      JSON.stringify(e) === JSON.stringify(a),
  ): boolean {
    const passed = compare(expected, actual);
    this.checks.push({
      id,
      group,
      name,
      classification,
      passed,
      expected,
      actual,
      ...(evidence ? { evidence } : {}),
    });
    console.log(
      `[${passed ? 'PASS' : 'FAIL'}] ${id} ${name}${
        passed ? '' : `\n  期望：${JSON.stringify(expected)}\n  实际：${JSON.stringify(actual)}`
      }`,
    );
    return passed;
  }

  check(
    id: string,
    group: string,
    name: string,
    classification: Check['classification'],
    actual: unknown,
    expected: unknown = true,
    compare?: (expected: any, actual: any) => boolean,
  ): boolean {
    return this.record(id, group, name, classification, expected, actual, undefined, compare);
  }

  async shot(page: any, name: string, options: Record<string, unknown> = {}): Promise<string> {
    mkdirSync(screenshotsDir, { recursive: true });
    const filePath = path.join(screenshotsDir, name);
    await page.screenshot({ path: filePath, ...options });
    const relative = path.relative(here, filePath);
    if (!this.screenshots.includes(relative)) this.screenshots.push(relative);
    return relative;
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    input: options.input ?? '',
    encoding: 'utf8',
    env: options.env ?? process.env,
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 100,
  label = '条件',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `等待${label}超时${lastError ? `：${lastError instanceof Error ? lastError.message : String(lastError)}` : ''}`,
  );
}

function generateCertificates(dir: string): { keyPath: string; certPath: string } {
  const keyPath = path.join(dir, 'server.key');
  const certPath = path.join(dir, 'server.crt');
  const result = runCommand('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '2',
    '-subj', '/CN=hub.mock.test',
    '-addext', 'subjectAltName=DNS:hub.mock.test,DNS:sources.mock.test,IP:127.0.0.1',
  ]);
  if (result.status !== 0) throw new Error(`生成测试证书失败：${result.stderr}`);
  return { keyPath, certPath };
}

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: any;
  setCookie: string[];
}

export function rawRequest(
  baseUrl: string,
  method: string,
  requestPath: string,
  options: { cookie?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<RawResponse> {
  const url = new URL(baseUrl);
  const headers: Record<string, string> = {
    accept: 'application/json',
    host: url.host,
    ...(options.headers ?? {}),
  };
  let payload: string | undefined;
  if (options.body !== undefined) {
    payload = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }
  if (options.cookie) headers.cookie = options.cookie;
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: Number(url.port),
        method,
        path: requestPath,
        rejectUnauthorized: false,
        servername: url.hostname,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = text.length > 0 ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          const rawSetCookie = res.headers['set-cookie'];
          const setCookie = Array.isArray(rawSetCookie)
            ? rawSetCookie
            : rawSetCookie
              ? [rawSetCookie]
              : [];
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json, setCookie });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export function cookieHeaderOf(setCookie: string[]): string {
  return setCookie.map((item) => item.split(';', 1)[0]).join('; ');
}

export async function apiLogin(
  baseUrl: string,
  password: string,
  remember = false,
): Promise<{ status: number; cookie: string; setCookie: string[]; session: any; response: RawResponse }> {
  const response = await rawRequest(baseUrl, 'POST', '/api/sessions', {
    headers: { origin: baseUrl },
    body: { password, remember },
  });
  return {
    status: response.status,
    cookie: cookieHeaderOf(response.setCookie),
    setCookie: response.setCookie,
    session: response.json?.data ?? null,
    response,
  };
}

export interface Instance {
  root: string;
  dataDir: string;
  baseUrl: string;
  app: any;
  proxy: https.Server;
  fetchStub: ReturnType<typeof createFetchStub>;
  controlled: ReturnType<typeof createControlledExecutor>;
  clock: { now: number };
  close(): Promise<void>;
}

export interface InstanceOptions {
  initialize?: boolean;
  password?: string;
  sources?: Record<string, string>;
  behaviors?: Record<string, NodeBehavior>;
  virtualClock?: boolean;
  startNow?: number;
  auth?: Record<string, unknown>;
}

export async function startInstance(options: InstanceOptions = {}): Promise<Instance> {
  if (!existsSync(path.join(webDir, 'index.html'))) {
    throw new Error('缺少前端构建产物 apps/web/dist，请先运行 pnpm build');
  }
  const root = mkdtempSync(path.join(tmpdir(), 'proxyhub-ph28-'));
  const dataDir = path.join(root, 'data');
  const { keyPath, certPath } = generateCertificates(root);
  const proxyOptions = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

  let appPort = 0;
  const proxy = https.createServer(proxyOptions, (req, res) => {
    if (appPort === 0) {
      res.writeHead(503);
      res.end('starting');
      return;
    }
    const headers = {
      ...req.headers,
      host: req.headers.host,
      'x-forwarded-proto': 'https',
      'x-forwarded-host': req.headers.host,
    };
    const upstream = http.request(
      { host: '127.0.0.1', port: appPort, method: req.method, path: req.url, headers },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('upstream error');
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', () => resolve());
  });
  const proxyAddress = proxy.address() as net.AddressInfo;
  const baseUrl = `https://hub.mock.test:${proxyAddress.port}`;
  const clock = { now: options.startNow ?? Date.now() };
  const fetchStub = createFetchStub(options.sources ?? {});
  const behaviors = options.behaviors ?? {};
  let delegate: ReturnType<typeof createControlledExecutor> | null = null;
  const executor: TaskExecutor = {
    run(context) {
      if (delegate === null) throw new Error('受控执行器尚未初始化');
      return delegate.executor.run(context);
    },
  };
  const app = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDir,
      publicBaseUrl: baseUrl,
    },
    auth: {
      now: options.virtualClock ? () => clock.now : () => Date.now(),
      ...(options.auth ?? {}),
    },
    sources: {
      fetchSubscription: fetchStub.fetcher,
      refreshBeforeTask: true,
    },
    scheduler: { executor },
  });
  delegate = createControlledExecutor(app.storage, behaviors);
  if (options.initialize !== false) {
    const password = options.password ?? ADMIN_PASSWORD;
    app.storage.auth.setAdminCredential({
      passwordHash: await hashPassword(password),
      updatedAt: new Date(Date.now()).toISOString(),
    });
  }
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address() as net.AddressInfo;
  appPort = address.port;
  return {
    root,
    dataDir,
    baseUrl,
    app,
    proxy,
    fetchStub,
    controlled: delegate,
    clock,
    async close() {
      await app.close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export async function launchBrowser(): Promise<{
  browser: any;
  newContext: (options?: Record<string, unknown>) => Promise<any>;
}> {
  const browser = await playwright.chromium.launch({
    headless: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP hub.mock.test 127.0.0.1'],
  });
  return {
    browser,
    newContext: (options = {}) =>
      browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 1280, height: 900 },
        ...options,
      }),
  };
}

/** 在页面初始化时安装确定性的剪贴板替身：记录写入、可切换失败。 */
export async function installClipboardStub(context: any): Promise<void> {
  await context.addInitScript(() => {
    const state = { copied: [] as string[], attempts: [] as string[], fail: false };
    (window as unknown as { __ph28Copy: typeof state }).__ph28Copy = state;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          state.attempts.push(text);
          if (state.fail) throw new Error('剪贴板被拒绝');
          state.copied.push(text);
        },
      },
    });
    document.execCommand = () => false;
  });
}

export async function openLogin(page: any, baseUrl: string): Promise<void> {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '管理员登录' }).waitFor();
}

export async function loginThroughUi(
  page: any,
  baseUrl: string,
  password: string,
  remember = false,
): Promise<void> {
  await openLogin(page, baseUrl);
  await page.getByLabel('管理密码').fill(password);
  const checkbox = page.getByLabel('保持登录 30 天');
  if (remember) await checkbox.check();
  else await checkbox.uncheck();
  const responsePromise = page.waitForResponse(
    (response: any) =>
      response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '登录' }).click();
  await responsePromise;
  await page.getByRole('heading', { name: /优选节点/ }).waitFor();
}

export async function noHorizontalOverflow(page: any): Promise<{ viewport: number; scrollWidth: number; bodyScrollWidth: number }> {
  const metrics = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  return metrics;
}

export async function measureContrast(page: any): Promise<Array<{ text: string; ratio: number; className: string; color: string; bg: string }>> {
  return await page.evaluate(() => {
    const parseColor = (value: string) => {
      const match = value.match(/rgba?\(([^)]+)\)/);
      if (!match) return null;
      const parts = match[1].split(',').map((item) => item.trim());
      const alpha = parts.length > 3 ? Number(parts[3]) : 1;
      return { r: Number(parts[0]), g: Number(parts[1]), b: Number(parts[2]), a: alpha };
    };
    const luminance = (color: { r: number; g: number; b: number }) => {
      const conv = (value: number) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * conv(color.r) + 0.7152 * conv(color.g) + 0.0722 * conv(color.b);
    };
    const blend = (fg: any, bg: any) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
      a: 1,
    });
    const backgroundOf = (element: Element) => {
      const layers: Array<{ r: number; g: number; b: number; a: number }> = [];
      let node: Element | null = element;
      while (node) {
        const style = getComputedStyle(node);
        const color = parseColor(style.backgroundColor);
        if (color && color.a > 0) {
          layers.push(color);
          if (color.a >= 1) break;
        }
        node = node.parentElement;
      }
      let bg = { r: 255, g: 255, b: 255, a: 1 };
      for (let index = layers.length - 1; index >= 0; index -= 1) bg = blend(layers[index], bg);
      const bodyColor = parseColor(getComputedStyle(document.body).backgroundColor);
      if (layers.length === 0 && bodyColor && bodyColor.a > 0) bg = blend(bodyColor, bg);
      return bg;
    };
    const results: Array<{ text: string; ratio: number; className: string; color: string; bg: string }> = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = (node.textContent ?? '').trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const fgRaw = parseColor(style.color);
      if (!fgRaw) continue;
      const bg = backgroundOf(el);
      const fg = fgRaw.a < 1 ? blend(fgRaw, bg) : fgRaw;
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      results.push({
        text: text.slice(0, 40),
        ratio: Math.round(ratio * 100) / 100,
        className: typeof el.className === 'string' ? el.className : '',
        color: style.color,
        bg: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
      });
    }
    return results;
  });
}

export async function measureTouchTargets(page: any): Promise<Array<{ tag: string; label: string; w: number; h: number }>> {
  return await page.evaluate(() => {
    const selectors = 'button, a[href], input:not([type="hidden"]), select, summary, label:has(input[type="radio"]), label:has(input[type="checkbox"])';
    const items: Array<{ tag: string; label: string; w: number; h: number }> = [];
    for (const el of Array.from(document.querySelectorAll(selectors))) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const input = el as HTMLInputElement;
      const hiddenChoice = el.tagName === 'INPUT' && (input.type === 'radio' || input.type === 'checkbox');
      const box = hiddenChoice ? (el.closest('label')?.getBoundingClientRect() ?? rect) : rect;
      const label = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 48);
      items.push({ tag: el.tagName.toLowerCase(), label, w: Math.round(box.width), h: Math.round(box.height) });
    }
    return items;
  });
}

export function writeJsonFile(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

export { playwright };
