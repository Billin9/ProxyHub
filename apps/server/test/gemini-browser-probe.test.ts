import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  DEFAULT_GEMINI_PAGE_TIMEOUT_MS,
  DEFAULT_GEMINI_TARGET_URL,
  GEMINI_PROBE_TEXT,
  probeGeminiPrompt,
  type GeminiProbeResult,
} from '../src/probe/gemini-browser-probe.ts';

/**
 * 隔离页面测试：全部页面来自仓库离线 fixtures 或本地合成 HTML，不访问真实 Gemini 与外网。
 * 真实 Gemini 线路（含真实受限页、验证码、登录拦截反例）需在 PH19 接入真实节点后单独记录；
 * 本文件的模拟结论不能替代真实页面证据。
 */

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const PAGES_DIR = path.join(REPO_ROOT, 'fixtures', 'pages');
const VERDICT_MATRIX_PATH = path.join(REPO_ROOT, 'fixtures', 'datasets', 'gemini-verdict-matrix.json');
const PAGE_NAME_PATTERN = /^[a-z0-9-]+\.html$/;

interface MatrixPage {
  case_id: string;
  page_file: string;
  http_status: number;
  mock_delay_ms?: number;
  expected: {
    verdict: 'accessible' | 'restricted' | 'unknown';
    reason: string | null;
    reason_detail?: string;
  };
}

interface MatrixFile {
  pages: MatrixPage[];
}

interface RecordedRequest {
  url: string;
  cookie: string | undefined;
}

interface FixtureServer {
  baseUrl: string;
  port: number;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

const SYNTHETIC_PAGES: Record<string, string> = {
  '/synthetic/service-unavailable': `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><title>Google Gemini</title></head>
<body><main><h1>Gemini is currently unavailable</h1><p>Please try again later.</p></main></body></html>`,
  '/synthetic/late-block': `<!doctype html>
<html><head><title>Google Gemini</title></head>
<body><textarea aria-label="Enter a prompt"></textarea>
<script>
setTimeout(() => { document.body.innerHTML = "<h1>Gemini isn't available in your country</h1>"; }, 130);
</script></body></html>`,
  '/synthetic/http-500': 'mock upstream error (fixture)',
  '/synthetic/main-thread-hang': `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><title>Google Gemini</title>
<style>.ql-editor{min-height:24px;width:420px;padding:8px;border:1px solid #ccc}</style></head>
<body><main><h1>Google Gemini</h1>
<div class="ql-editor" contenteditable="true" role="textbox" aria-label="Enter a prompt for Gemini"></div>
</main>
<script>setTimeout(function () { while (true) { /* 模拟页面主线程卡死 */ } }, 50);</script>
</body></html>`,
  '/synthetic/login-form': `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><title>Sign in - Google Accounts</title></head>
<body><main><h1>Sign in</h1><p>Use your Google Account</p>
<input type="email" autocomplete="username" aria-label="Email">
<input type="password" aria-label="Password">
<button type="button">Next</button></main></body></html>`,
  '/synthetic/rendered-error': `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><title>Google Gemini</title></head>
<body><main><h1>Something went wrong</h1><p>Please try again later.</p></main></body></html>`,
  '/synthetic/unrelated-textbox': `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><title>Service portal</title>
<style>.ql-editor{min-height:24px;width:420px;padding:8px;border:1px solid #ccc}</style></head>
<body><main><h1>Service portal</h1>
<div class="ql-editor" contenteditable="true" role="textbox" aria-label="Enter a prompt for Gemini"></div>
</main></body></html>`,
  '/synthetic/delayed-render': `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><title>Google Gemini</title>
<style>.ql-editor{min-height:24px;width:420px;padding:8px;border:1px solid #ccc}</style></head>
<body><main><div id="mount"></div></main>
<script>
setTimeout(function () {
  var prompt = document.createElement('div');
  prompt.id = 'prompt';
  prompt.className = 'ql-editor';
  prompt.setAttribute('contenteditable', 'true');
  prompt.setAttribute('role', 'textbox');
  prompt.setAttribute('aria-label', 'Enter a prompt for Gemini');
  document.getElementById('mount').appendChild(prompt);
  var state = { focused: 0, inputEvents: 0, cleared: 0, enterPressed: 0, sendClicked: 0, submitted: false, lastText: '' };
  window.__proxyhubEvents = state;
  var hadText = false;
  prompt.addEventListener('focus', function () { state.focused += 1; });
  prompt.addEventListener('input', function () {
    state.inputEvents += 1;
    state.lastText = prompt.textContent;
    var hasText = prompt.textContent.trim() !== '';
    if (hasText) hadText = true;
    else if (hadText) { state.cleared += 1; hadText = false; }
  });
  prompt.addEventListener('keydown', function (event) { if (event.key === 'Enter') { event.preventDefault(); state.enterPressed += 1; } });
}, 1200);
</script></body></html>`,
  '/synthetic/isolation': `<!doctype html>
<html lang="en-US"><head><meta charset="utf-8"><title>Google Gemini</title>
<style>.ql-editor{min-height:24px;width:420px;padding:8px;border:1px solid #ccc}</style></head>
<body><main id="root"></main>
<script>
(function () {
  var seen = document.cookie.indexOf('proxyhub_probe_seen=1') !== -1;
  if (!seen) {
    try { seen = window.localStorage.getItem('proxyhub_probe_seen') === '1'; } catch (error) { seen = false; }
  }
  if (seen) {
    var blocked = document.createElement('h1');
    blocked.textContent = "Gemini isn't available in your country";
    document.getElementById('root').appendChild(blocked);
    return;
  }
  document.cookie = 'proxyhub_probe_seen=1; Max-Age=3600; path=/';
  try { window.localStorage.setItem('proxyhub_probe_seen', '1'); } catch (error) { /* 忽略存储失败 */ }
  var prompt = document.createElement('div');
  prompt.id = 'prompt';
  prompt.className = 'ql-editor';
  prompt.setAttribute('contenteditable', 'true');
  prompt.setAttribute('role', 'textbox');
  prompt.setAttribute('aria-label', 'Enter a prompt for Gemini');
  document.getElementById('root').appendChild(prompt);
  var state = { focused: 0, inputEvents: 0, cleared: 0, enterPressed: 0, sendClicked: 0, submitted: false, lastText: '' };
  window.__proxyhubEvents = state;
  var hadText = false;
  prompt.addEventListener('focus', function () { state.focused += 1; });
  prompt.addEventListener('input', function () {
    state.inputEvents += 1;
    state.lastText = prompt.textContent;
    var hasText = prompt.textContent.trim() !== '';
    if (hasText) hadText = true;
    else if (hadText) { state.cleared += 1; hadText = false; }
  });
  prompt.addEventListener('keydown', function (event) { if (event.key === 'Enter') { event.preventDefault(); state.enterPressed += 1; } });
})();
</script></body></html>`,
};

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function serveHtml(res: http.ServerResponse, body: string, status = 200): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function startFixtureServer(): Promise<FixtureServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const requestUrl = req.url ?? '/';
    requests.push({ url: requestUrl, cookie: req.headers.cookie });
    const parsed = new URL(requestUrl, 'http://127.0.0.1');
    const pathname = parsed.pathname;

    if (pathname === '/favicon.ico') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }

    if (pathname === '/timeout') {
      const delay = Number(parsed.searchParams.get('delay') ?? '35000');
      const pageParam = parsed.searchParams.get('page') ?? 'accessible.html';
      const pageName = PAGE_NAME_PATTERN.test(pageParam) ? pageParam : 'accessible.html';
      const filePath = path.join(PAGES_DIR, pageName);
      const body = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
      const timer = setTimeout(() => {
        if (!res.writableEnded) serveHtml(res, body);
      }, Number.isFinite(delay) && delay > 0 ? delay : 35000);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (pathname.startsWith('/pages/')) {
      const pageName = pathname.slice('/pages/'.length);
      if (!PAGE_NAME_PATTERN.test(pageName)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('invalid page name');
        return;
      }
      const filePath = path.join(PAGES_DIR, pageName);
      if (!existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      serveHtml(res, readFileSync(filePath, 'utf8'));
      return;
    }

    if (pathname === '/synthetic/http-500') {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(SYNTHETIC_PAGES[pathname]);
      return;
    }

    if (pathname === '/synthetic/empty-response') {
      req.socket.destroy();
      return;
    }

    const synthetic = SYNTHETIC_PAGES[pathname];
    if (synthetic !== undefined) {
      serveHtml(res, synthetic);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  const port = await listen(server);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => closeServer(server),
  };
}

async function runPool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function loadMatrix(): MatrixPage[] {
  const matrix = JSON.parse(readFileSync(VERDICT_MATRIX_PATH, 'utf8')) as MatrixFile;
  return matrix.pages;
}

function expectedCanonical(page: MatrixPage): { kind: string; reason: string | null } {
  if (page.expected.verdict === 'accessible') return { kind: 'accessible', reason: null };
  if (page.expected.verdict === 'restricted') return { kind: 'restricted', reason: 'region_unsupported' };
  switch (page.expected.reason_detail) {
    case 'captcha':
      return { kind: 'unknown', reason: 'captcha' };
    case 'login_intercept':
      return { kind: 'unknown', reason: 'login_intercept' };
    case 'timeout':
      return { kind: 'unknown', reason: 'timeout' };
    case 'blank':
      return { kind: 'unknown', reason: 'blank_page' };
    case 'static_title_only':
    case 'unrendered_http200':
    case 'page_unrecognized':
      return { kind: 'unknown', reason: 'unrecognized_question_ui' };
    default:
      throw new Error(`未映射的 fixture reason_detail：${page.case_id}`);
  }
}

function assertAccessibleEvidence(result: GeminiProbeResult, label: string, expectedOrigin?: string): void {
  const { verdict, evidence } = result;
  assert.equal(verdict.kind, 'accessible', `${label}: 应判定可访问`);
  assert.equal(verdict.reason, null, `${label}: 可访问原因应为空`);
  assert.match(verdict.observedAt, /^\d{4}-\d{2}-\d{2}T/, `${label}: observedAt 应为 ISO 时间`);
  assert.equal(evidence.httpStatus, 200, `${label}: HTTP 200`);
  assert.equal(evidence.blockingSignal, null, `${label}: 不应命中阻断提示`);
  assert.equal(evidence.freshContext, true, `${label}: 应为全新未登录上下文`);
  assert.equal(evidence.initialCookieCount, 0, `${label}: 初始 cookie 应为 0`);
  assert.equal(evidence.sent, false, `${label}: 不应发送问题`);
  assert.deepEqual(evidence.sendLikeRequests, [], `${label}: 不应出现发送类请求`);
  if (expectedOrigin !== undefined) {
    assert.ok(evidence.requestCount >= 1, `${label}: 应观察到页面请求`);
    assert.deepEqual(evidence.requestOrigins, [expectedOrigin], `${label}: 请求应仅来自本地模拟服务`);
  }
  assert.equal(evidence.urlUnchanged, true, `${label}: 交互前后 URL 不变`);
  assert.ok(evidence.prompt, `${label}: 应记录提问框证据`);

  const prompt = evidence.prompt!;
  assert.equal(prompt.visible, true, `${label}: 提问框可见`);
  assert.equal(prompt.editable, true, `${label}: 提问框可编辑`);
  assert.equal(prompt.inViewport, true, `${label}: 提问框位于视口内`);
  assert.equal(prompt.hitTestOk, true, `${label}: 提问框命中测试通过`);
  assert.equal(prompt.focused, true, `${label}: 真实点击后获得焦点`);
  assert.equal(prompt.typedOk, true, `${label}: 键入文本一致`);
  assert.equal(prompt.clearedOk, true, `${label}: 全选退格后清空`);
  assert.equal(prompt.stillUsableAfter, true, `${label}: 交互后提问框仍可用`);
  assert.equal(prompt.typedText, GEMINI_PROBE_TEXT, `${label}: 键入文本应为约定探测文本`);
  assert.equal(prompt.clearedText, '', `${label}: 清空后文本应为空`);

  const events = evidence.fixtureEvents;
  assert.ok(events, `${label}: 模拟页应回传 __proxyhubEvents`);
  assert.ok(events!.focused >= 1, `${label}: focused >= 1`);
  assert.ok(events!.inputEvents >= 2, `${label}: inputEvents >= 2`);
  assert.ok(events!.cleared >= 1, `${label}: cleared >= 1`);
  assert.equal(events!.enterPressed, 0, `${label}: enterPressed 应为 0`);
  assert.equal(events!.sendClicked, 0, `${label}: sendClicked 应为 0`);
  assert.equal(events!.submitted, false, `${label}: submitted 应为 false`);
  assert.equal(events!.lastText, '', `${label}: 清空后 lastText 应为空`);
}

test('Gemini 判定矩阵：离线模拟页（可访问、受限、未知）', { timeout: 60_000 }, async () => {
  const matrixPages = loadMatrix();
  assert.ok(matrixPages.length >= 13, '应加载完整离线判定矩阵');

  const server = await startFixtureServer();
  try {
    const results = await runPool(matrixPages, 3, async (page) => {
      const isTimeoutRoute = page.case_id === 'timeout';
      const targetUrl = isTimeoutRoute
        ? `${server.baseUrl}/timeout?delay=${page.mock_delay_ms ?? 35000}&page=accessible.html`
        : `${server.baseUrl}/${page.page_file}`;
      const result = await probeGeminiPrompt({
        targetUrl,
        // 清单中 timeout 路由真实延迟 35 秒；常规测试缩短单页超时以控制耗时，
        // 默认 30 秒超时由单独慢测验证。
        timeoutMs: isTimeoutRoute ? 1_200 : undefined,
        now: () => new Date('2026-12-17T00:00:00.000Z'),
      });
      return { page, result };
    });

    for (const { page, result } of results) {
      const label = page.case_id;
      const expected = expectedCanonical(page);
      assert.equal(result.verdict.kind, expected.kind, `${label}: 判定类型`);
      assert.equal(result.verdict.reason, expected.reason, `${label}: 判定原因`);

      if (expected.kind === 'accessible') {
        assertAccessibleEvidence(result, label, server.baseUrl);
        assert.equal(result.evidence.fixtureEvents?.lastText, '', `${label}: 输入已清空`);
        // 可访问页含正常 Sign in 入口，不应被判为登录拦截。
        assert.equal(result.evidence.loginFormVisible, false, `${label}: 正常登录入口不是登录拦截`);
      }

      if (expected.kind === 'restricted') {
        assert.equal(result.evidence.httpStatus, 200, `${label}: 受限页仍为 HTTP 200`);
        assert.equal(result.evidence.blockingSignal?.kind, 'restricted', `${label}: 命中明确受限提示`);
        assert.equal(result.evidence.blockingSignal?.reason, 'region_unsupported', `${label}: 地区不受支持`);
        assert.equal(result.evidence.sent, false, `${label}: 不发送问题`);
        assert.equal(result.evidence.prompt, null, `${label}: 受限页不执行输入交互`);
        if (label === 'restricted-occluded-input') {
          assert.ok(
            result.evidence.promptCandidates.length > 0,
            '被遮挡页应观察到残留输入框候选',
          );
          assert.ok(
            result.evidence.promptCandidates.every((candidate) => !candidate.usable),
            '被遮挡的残留输入框不得判为可用',
          );
        }
      }

      if (expected.kind === 'unknown') {
        assert.equal(result.evidence.sent, false, `${label}: 不发送问题`);
        if (label === 'captcha') {
          assert.equal(result.evidence.blockingSignal?.kind, 'captcha');
        } else if (label === 'login-wall') {
          assert.equal(result.evidence.blockingSignal?.kind, 'login_intercept');
        } else if (label === 'timeout') {
          assert.equal(result.evidence.httpStatus, null, '超时未取得响应');
          assert.equal(result.evidence.finalUrl, null, '超时无最终地址');
          assert.ok(result.evidence.durationMs >= 1_000, '超时耗时应符合单页超时设置');
          assert.match(result.evidence.error ?? '', /timeout|超时/i, '应记录超时错误');
        } else if (label === 'blank') {
          assert.equal(result.evidence.visibleTextSample, '', '空白页可见文本为空');
          assert.equal(result.evidence.blockingSignal, null);
        } else if (label === 'static-title-only' || label === 'unknown-page') {
          assert.equal(result.evidence.blockingSignal, null, '不得判为明确受限');
        } else if (label === 'http200-unrendered') {
          assert.equal(result.evidence.httpStatus, 200);
          assert.equal(result.evidence.blockingSignal, null, 'HTTP 200 未渲染页不得判为受限');
          assert.equal(result.evidence.promptCandidates.length, 0, 'template 内 contenteditable 不应被识别为输入框');
          assert.equal(result.evidence.prompt, null);
        }
      }
    }

    const timeoutResult = results.find(({ page }) => page.case_id === 'timeout')!.result;
    assert.equal(timeoutResult.verdict.kind, 'unknown');
    assert.equal(timeoutResult.verdict.reason, 'timeout');
    assert.equal(timeoutResult.verdict.observedAt, '2026-12-17T00:00:00.000Z', '应使用注入的观测时钟');
  } finally {
    await server.close();
  }
});

test('稳定窗口：无脚本静态页可提前收尾，瞬时提问框后出现阻断仍按受限处理', async () => {
  const server = await startFixtureServer();
  try {
    const [blank, transient] = await Promise.all([
      probeGeminiPrompt({ targetUrl: server.baseUrl + '/pages/blank.html', timeoutMs: 1_900 }),
      probeGeminiPrompt({ targetUrl: server.baseUrl + '/synthetic/late-block' }),
    ]);
    assert.equal(blank.verdict.reason, 'blank_page');
    assert.equal(transient.verdict.kind, 'restricted');
    assert.equal(transient.verdict.reason, 'region_unsupported');
    assert.equal(transient.evidence.sent, false);
    assert.equal(transient.evidence.prompt, null);
  } finally {
    await server.close();
  }
});

test('加载失败、服务不可用、延迟渲染与页面识别补充', { timeout: 60_000 }, async () => {
  const server = await startFixtureServer();
  try {
    const [
      http500,
      emptyResponse,
      renderedError,
      loginForm,
      mainThreadHang,
      serviceUnavailable,
      delayed,
      unrelatedTextbox,
    ] = await Promise.all([
      probeGeminiPrompt({ targetUrl: `${server.baseUrl}/synthetic/http-500` }),
      probeGeminiPrompt({ targetUrl: `${server.baseUrl}/synthetic/empty-response` }),
      probeGeminiPrompt({ targetUrl: `${server.baseUrl}/synthetic/rendered-error` }),
      probeGeminiPrompt({ targetUrl: `${server.baseUrl}/synthetic/login-form` }),
      probeGeminiPrompt({ targetUrl: `${server.baseUrl}/synthetic/main-thread-hang`, timeoutMs: 1_200 }),
      probeGeminiPrompt({ targetUrl: `${server.baseUrl}/synthetic/service-unavailable` }),
      probeGeminiPrompt({ targetUrl: `${server.baseUrl}/synthetic/delayed-render` }),
      probeGeminiPrompt({ targetUrl: `${server.baseUrl}/synthetic/unrelated-textbox` }),
    ]);

    assert.equal(http500.verdict.kind, 'unknown');
    assert.equal(http500.verdict.reason, 'load_failed');
    assert.equal(http500.evidence.httpStatus, 500);

    assert.equal(emptyResponse.verdict.kind, 'unknown');
    assert.equal(emptyResponse.verdict.reason, 'load_failed');
    assert.equal(emptyResponse.evidence.networkError, true);
    assert.match(emptyResponse.evidence.error ?? '', /ERR_EMPTY_RESPONSE|empty/i);

    assert.equal(renderedError.verdict.kind, 'unknown');
    assert.equal(renderedError.verdict.reason, 'load_failed');
    assert.equal(renderedError.evidence.httpStatus, 200);
    assert.equal(renderedError.evidence.blockingSignal, null);

    assert.equal(loginForm.verdict.kind, 'unknown');
    assert.equal(loginForm.verdict.reason, 'login_intercept');
    assert.equal(loginForm.evidence.blockingSignal?.source, 'login_form');
    assert.equal(loginForm.evidence.loginFormVisible, true);

    assert.equal(mainThreadHang.verdict.kind, 'unknown');
    assert.equal(mainThreadHang.verdict.reason, 'timeout');
    assert.ok(mainThreadHang.evidence.durationMs >= 1_000, '主线程卡死也应按单页超时返回');
    assert.ok(mainThreadHang.evidence.durationMs < 6_000, '清理不应无限等待');

    assert.equal(serviceUnavailable.verdict.kind, 'restricted');
    assert.equal(serviceUnavailable.verdict.reason, 'service_unavailable');
    assert.equal(serviceUnavailable.evidence.blockingSignal?.kind, 'restricted');
    assert.equal(serviceUnavailable.evidence.blockingSignal?.source, 'visible_text');
    assert.equal(serviceUnavailable.evidence.httpStatus, 200);

    assertAccessibleEvidence(delayed, 'delayed-render', server.baseUrl);
    assert.ok(delayed.evidence.durationMs >= 1_200, '应等待脚本真实渲染后再判定');

    assert.equal(unrelatedTextbox.verdict.kind, 'unknown');
    assert.equal(unrelatedTextbox.verdict.reason, 'unrecognized_question_ui');
    assert.equal(unrelatedTextbox.evidence.blockingSignal, null);
    assert.equal(unrelatedTextbox.evidence.prompt, null);
  } finally {
    await server.close();
  }
});

test('指定节点代理接入：浏览器请求经代理且不直连回退', { timeout: 60_000 }, async () => {
  const fixture = await startFixtureServer();
  const proxyRequests: string[] = [];
  const proxyServer = http.createServer((req, res) => {
    const rawUrl = req.url ?? '';
    proxyRequests.push(rawUrl);
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('absolute-form URL required');
      return;
    }
    if (target.hostname !== '127.0.0.1') {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('only local fixture host allowed');
      return;
    }
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('upstream error');
    });
    req.pipe(upstream);
  });
  const proxyPort = await listen(proxyServer);

  try {
    const proxied = await probeGeminiPrompt({
      targetUrl: `${fixture.baseUrl}/pages/accessible.html`,
      proxyServer: `http://127.0.0.1:${proxyPort}`,
    });
    assertAccessibleEvidence(proxied, 'proxy-accessible', fixture.baseUrl);
    assert.equal(proxied.evidence.usedProxy, true);
    assert.ok(
      proxyRequests.some((url) => url.includes('/pages/accessible.html')),
      `指定代理应收到页面请求，实际=${JSON.stringify(proxyRequests)}`,
    );

    // 代理不可达时不得退回直连，目标站不应收到任何请求。
    const brokenProxy = http.createServer((req) => {
      req.socket.destroy();
    });
    const brokenProxyPort = await listen(brokenProxy);
    try {
      const requestsBefore = fixture.requests.length;
      const failed = await probeGeminiPrompt({
        targetUrl: `${fixture.baseUrl}/pages/accessible.html`,
        proxyServer: `http://127.0.0.1:${brokenProxyPort}`,
        timeoutMs: 5_000,
      });
      assert.equal(failed.verdict.kind, 'unknown');
      assert.equal(failed.verdict.reason, 'load_failed');
      assert.equal(fixture.requests.length, requestsBefore, '代理失败时不得直连目标站');
    } finally {
      await closeServer(brokenProxy);
    }
  } finally {
    await closeServer(proxyServer);
    await fixture.close();
  }
});

test('独立未登录环境：Cookie/本地存储不跨探测复用，每次关闭上下文', { timeout: 60_000 }, async () => {
  const server = await startFixtureServer();
  try {
    const targetUrl = `${server.baseUrl}/synthetic/isolation`;
    const first = await probeGeminiPrompt({ targetUrl });
    const second = await probeGeminiPrompt({ targetUrl });

    assertAccessibleEvidence(first, 'isolation-first', server.baseUrl);
    assertAccessibleEvidence(second, 'isolation-second', server.baseUrl);
    assert.equal(first.evidence.freshContext, true);
    assert.equal(second.evidence.freshContext, true);
    assert.equal(second.evidence.initialCookieCount, 0);

    const isolationRequests = server.requests.filter((request) => request.url.startsWith('/synthetic/isolation'));
    assert.ok(isolationRequests.length >= 2, '两次探测应各自请求页面');
    assert.ok(
      isolationRequests.every((request) => !request.cookie?.includes('proxyhub_probe_seen')),
      `请求不应携带上次环境写入的 Cookie，实际=${JSON.stringify(isolationRequests)}`,
    );
  } finally {
    await server.close();
  }
});

test('探测参数校验与默认值', async () => {
  assert.equal(DEFAULT_GEMINI_PAGE_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_GEMINI_TARGET_URL, 'https://gemini.google.com/');

  await assert.rejects(
    () => probeGeminiPrompt({ targetUrl: 'http://127.0.0.1:1/', probeText: 'line1\nline2' }),
    /不能包含换行/,
  );
  await assert.rejects(
    () => probeGeminiPrompt({ targetUrl: 'http://127.0.0.1:1/', probeText: '' }),
    /不能为空/,
  );
  await assert.rejects(
    () => probeGeminiPrompt({ targetUrl: 'https://gemini.google.com/app' }),
    /仅允许本机回环测试目标/,
  );
  await assert.rejects(
    () => probeGeminiPrompt({ targetUrl: 'http://127.0.0.1:1/', timeoutMs: 0 }),
    /超时需为正数/,
  );
  await assert.rejects(
    () => probeGeminiPrompt({ targetUrl: 'http://127.0.0.1:1/', proxyServer: 'ftp://127.0.0.1:1234' }),
    /仅支持 http\/https\/socks5/,
  );
});

test(
  '默认 30 秒单页超时（慢测，设置 PROXYHUB_SLOW_PROBE_TEST=1 开启）',
  { timeout: 60_000, skip: process.env.PROXYHUB_SLOW_PROBE_TEST !== '1' },
  async () => {
    const server = await startFixtureServer();
    try {
      const startedAt = Date.now();
      const result = await probeGeminiPrompt({
        targetUrl: `${server.baseUrl}/timeout?delay=35000&page=accessible.html`,
      });
      const elapsed = Date.now() - startedAt;
      assert.equal(result.verdict.kind, 'unknown');
      assert.equal(result.verdict.reason, 'timeout');
      assert.ok(elapsed >= 29_000, `实际耗时 ${elapsed}ms，应达到默认 30 秒超时`);
      assert.ok(elapsed < 40_000, `实际耗时 ${elapsed}ms，不应无限等待`);
    } finally {
      await server.close();
    }
  },
);
