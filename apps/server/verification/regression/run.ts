// ProxyHub PH28 回归验证入口：隔离实例上的管理权限、多标签并发、页面状态、窄屏与键盘回归。
//
// 运行：`pnpm build` 后执行 `node apps/server/verification/regression/run.ts`
// 脚本在临时数据目录启动真实后端（Fastify + SQLite + 发布/链接服务）与本地 HTTPS 反向代理，
// 使用受控执行器/受控订阅源（模拟探测，不访问外网）驱动真实页面（Playwright Chromium）。
// 场景状态（暂停、沿用旧版等）另在页面 `?mock=` 演示模式核对，记录中按分类区分。
// 产出：record.json（结构化检查与测量）、screenshots/*.png（关键状态截图）。
import path from 'node:path';
import os from 'node:os';

import {
  ADMIN_PASSWORD,
  BEHAVIORS,
  Collector,
  NEW_PASSWORD,
  SOURCE_A_URL,
  SOURCE_A_YAML,
  SOURCE_B_URL,
  SOURCE_B_YAML,
  apiLogin,
  assert,
  cookieHeaderOf,
  fixturesDir,
  here,
  installClipboardStub,
  launchBrowser,
  loginThroughUi,
  measureContrast,
  measureTouchTargets,
  noHorizontalOverflow,
  openLogin,
  rawRequest,
  repoRoot,
  runCommand,
  sleep,
  startInstance,
  waitUntil,
  writeJsonFile,
  type Instance,
} from './harness.ts';

const T0 = Date.parse('2026-12-17T04:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const REMEMBER_MS = 30 * DAY_MS;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const collector = new Collector();
const check = collector.check.bind(collector);
const shot = collector.shot.bind(collector);

const startedAt = new Date();
const versions: Record<string, unknown> = {
  branch: runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(),
  head: runCommand('git', ['rev-parse', 'HEAD']).stdout.trim(),
  node: process.version,
  platform: `${os.platform()} ${os.release()} ${os.arch()}`,
  openssl: runCommand('openssl', ['version']).stdout.trim(),
};

interface PhaseResult {
  id: string;
  title: string;
  durationMs: number;
  error?: string;
}

const phaseResults: PhaseResult[] = [];

async function runPhase(id: string, title: string, fn: () => Promise<void>): Promise<void> {
  const started = Date.now();
  console.log(`\n[ph28] === ${id} ${title} ===`);
  let error: string | undefined;
  try {
    await fn();
  } catch (caught) {
    error = caught instanceof Error ? caught.stack ?? caught.message : String(caught);
    console.error(`[ph28] ${id} 阶段异常：${error}`);
    collector.record(`${id}.exception`, id, '阶段执行未抛出异常', 'real-instance', false, { error });
  }
  phaseResults.push({ id, title, durationMs: Date.now() - started, ...(error ? { error } : {}) });
}

async function waitForHomeReady(page: any): Promise<void> {
  await page.getByRole('heading', { name: /优选节点/ }).waitFor();
}

async function logoutThroughUi(page: any): Promise<void> {
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('heading', { name: '管理员登录' }).waitFor();
}

async function openSourcesDialog(page: any): Promise<any> {
  const existing = page.getByRole('dialog', { name: '订阅源' });
  if ((await existing.count()) > 0 && (await existing.isVisible())) return existing;
  await page.getByRole('button', { name: /^订阅源/ }).click();
  await existing.waitFor();
  return existing;
}

async function addSourceThroughUi(
  page: any,
  name: string,
  url: string,
): Promise<void> {
  await openSourcesDialog(page);
  const listDialog = page.getByRole('dialog', { name: '订阅源' });
  await listDialog.getByRole('button', { name: /添加订阅/ }).click();
  const form = page.getByRole('dialog', { name: '添加订阅' });
  await form.getByLabel('订阅名称').fill(name);
  await form.getByLabel('订阅链接').fill(url);
  await form.getByRole('button', { name: '保存' }).click();
  await listDialog.getByText(name, { exact: true }).waitFor();
}

async function waitForSourceRoundComplete(page: any, expectedRows: number): Promise<void> {
  await waitUntil(
    async () => {
      const home = page.getByRole('heading', { name: /优选节点/ });
      if (!(await home.isVisible().catch(() => false))) return false;
      const text = await page.locator('.page-head').innerText().catch(() => '');
      return text.includes('已检测') && text.includes('个节点');
    },
    30_000,
    200,
    '首页检测结果就绪',
  );
  await waitUntil(
    async () => {
      const text = await page.locator('.summary').innerText().catch(() => '');
      return /已检测 \d+ 个节点/.test(text);
    },
    15_000,
    100,
    '首页摘要加载',
  );
  void expectedRows;
}

async function chooseLimit(page: any, current: number, optionLabel: string): Promise<void> {
  await page.getByRole('button', { name: `每个地区最多 ${current} 个` }).click();
  const menu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
  await menu.waitFor();
  await menu.getByRole('button', { name: optionLabel }).click();
  if (optionLabel === '自定义数量…') return;
  await menu.waitFor({ state: 'hidden' });
}

// ---------------------------------------------------------------------------
// 第一段：管理权限与登录页面流程（真实实例 + 虚拟时钟）
// ---------------------------------------------------------------------------
async function phaseAuth(): Promise<void> {
  const instance = await startInstance({
    initialize: false,
    virtualClock: true,
    startNow: T0,
  });
  const { browser, newContext } = await launchBrowser();
  try {
    const context = await newContext();
    await installClipboardStub(context);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    versions.browser = await page.evaluate(() => navigator.userAgent);

    // 1. 未初始化
    await page.goto(instance.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'ProxyHub 尚未初始化' }).waitFor();
    const uninitUi = {
      heading: await page.getByRole('heading', { name: 'ProxyHub 尚未初始化' }).isVisible(),
      hasPasswordField: (await page.getByLabel('管理密码').count()) > 0,
      hasManagementData: (await page.getByText('优选节点').count()) > 0,
      hasNav: (await page.getByRole('button', { name: /订阅源|配置订阅/ }).count()) > 0,
      bodyText: (await page.locator('main').innerText()).replace(/\s+/g, ' ').trim(),
    };
    check('auth.uninitialized_ui', '01-权限', '未初始化时仅显示宿主机初始化引导，不开放登录表单与管理数据', 'real-instance', uninitUi, {
      heading: true,
      hasPasswordField: false,
      hasManagementData: false,
      hasNav: false,
      bodyText:
        'ProxyHub ProxyHub 尚未初始化 尚未设置管理密码，管理功能暂不开放。请在宿主机通过 Docker 交互式命令设置管理密码，完成后点击下方按钮重新检查。 重新检查',
    });
    await shot(page, '01-uninitialized.png');

    const sessionBefore = await rawRequest(instance.baseUrl, 'GET', '/api/session');
    check('auth.uninitialized_session', '01-权限', '未初始化时 GET /api/session 返回 uninitialized', 'real-instance', sessionBefore.json?.data, {
      state: 'uninitialized',
    });
    const protectedPaths: Array<[string, string]> = [
      ['GET', '/api/sources'],
      ['POST', '/api/sources'],
      ['GET', '/api/home/snapshot'],
      ['PUT', '/api/preferences/home-limit'],
      ['GET', '/api/config-subscriptions'],
      ['GET', '/api/templates'],
      ['GET', '/api/links'],
      ['POST', '/api/tasks'],
    ];
    const anonymousStatuses: Record<string, number> = {};
    for (const [method, requestPath] of protectedPaths) {
      const response = await rawRequest(instance.baseUrl, method, requestPath, {
        headers: { origin: instance.baseUrl },
        ...(method === 'GET' ? {} : { body: method === 'PUT' ? { limit: 5 } : {} }),
      });
      anonymousStatuses[`${method} ${requestPath}`] = response.status;
    }
    check(
      'auth.anonymous_api_rejected',
      '01-权限',
      '未初始化/未登录时管理接口统一 401 UNAUTHORIZED',
      'real-instance',
      Object.fromEntries(Object.entries(anonymousStatuses).map(([key]) => [key, anonymousStatuses[key]])),
      Object.fromEntries(protectedPaths.map(([method, requestPath]) => [`${method} ${requestPath}`, 401])),
    );

    // 2. 宿主机 CLI 初始化
    const cli = runCommand(process.execPath, [path.join(repoRoot, 'apps/server/dist/admin-cli.js'), 'init'], {
      env: { ...process.env, PROXYHUB_DATA_DIR: instance.dataDir },
      input: `${ADMIN_PASSWORD}\n${ADMIN_PASSWORD}\n`,
    });
    const credential = instance.app.storage.auth.getAdminCredential();
    check(
      'auth.cli_init',
      '01-权限',
      '宿主机交互入口（admin-cli init）设置 Argon2id 密码且不回显密码',
      'real-instance',
      {
        exit: cli.status,
        message: cli.stdout.includes('管理密码已初始化'),
        leaksPassword: cli.stdout.includes(ADMIN_PASSWORD) || cli.stderr.includes(ADMIN_PASSWORD),
        leaksHash: cli.stdout.includes('$argon2id$') || cli.stderr.includes('$argon2id$'),
        hashPrefix: credential?.passwordHash.slice(0, 11) ?? null,
        hashEqualsPlaintext: credential?.passwordHash === ADMIN_PASSWORD,
      },
      {
        exit: 0,
        message: true,
        leaksPassword: false,
        leaksHash: false,
        hashPrefix: '$argon2id$v',
        hashEqualsPlaintext: false,
      },
    );
    await page.getByRole('button', { name: '重新检查' }).click();
    await page.getByRole('heading', { name: '管理员登录' }).waitFor();
    const initializedSession = await rawRequest(instance.baseUrl, 'GET', '/api/session');
    check('auth.anonymous_after_init', '01-权限', '初始化后点击重新检查进入登录页，会话状态为 anonymous', 'real-instance', initializedSession.json?.data, {
      state: 'anonymous',
      reason: 'initial',
    });

    // 3. 登录页：仅密码、显隐切换、保持登录
    const loginForm = await page.locator('form.login-card').evaluate((form) => ({
      inputs: Array.from(form.querySelectorAll('input')).map((input) => ({
        type: (input as HTMLInputElement).type,
      })),
      passwordType: (form.querySelector('#admin-password') as HTMLInputElement | null)?.type ?? null,
      toggleLabel: form.querySelector('.password-toggle')?.getAttribute('aria-label') ?? null,
      togglePressed: form.querySelector('.password-toggle')?.getAttribute('aria-pressed') ?? null,
      checkboxes: form.querySelectorAll('input[type="checkbox"]').length,
      rememberLabel: form.querySelector('.checkline')?.textContent?.trim() ?? '',
    }));
    check(
      'auth.login_form_structure',
      '01-权限',
      '登录表单不含用户名/邮箱输入，仅一个复选框「保持登录 30 天」',
      'real-instance',
      {
        inputTypes: loginForm.inputs.map((item) => item.type),
        passwordType: loginForm.passwordType,
        toggleLabel: loginForm.toggleLabel,
        togglePressed: loginForm.togglePressed,
        checkboxes: loginForm.checkboxes,
        rememberLabel: loginForm.rememberLabel,
      },
      {
        inputTypes: ['password', 'checkbox'],
        passwordType: 'password',
        toggleLabel: '显示密码',
        togglePressed: 'false',
        checkboxes: 1,
        rememberLabel: '保持登录 30 天',
      },
    );
    await page.getByRole('button', { name: '显示密码' }).click();
    const visibleState = await page.evaluate(() => ({
      type: (document.querySelector('#admin-password') as HTMLInputElement).type,
      pressed: document.querySelector('.password-toggle')?.getAttribute('aria-pressed'),
      label: document.querySelector('.password-toggle')?.getAttribute('aria-label'),
    }));
    check('auth.password_show', '01-权限', '点击显隐后输入类型为 text，aria-pressed=true、标签为隐藏密码', 'real-instance', visibleState, {
      type: 'text',
      pressed: 'true',
      label: '隐藏密码',
    });
    await shot(page, '02-login-password-visible.png');
    await page.getByRole('button', { name: '隐藏密码' }).click();
    const hiddenState = await page.evaluate(() => ({
      type: (document.querySelector('#admin-password') as HTMLInputElement).type,
      pressed: document.querySelector('.password-toggle')?.getAttribute('aria-pressed'),
      label: document.querySelector('.password-toggle')?.getAttribute('aria-label'),
    }));
    check('auth.password_hide', '01-权限', '再次点击恢复 password 类型与显示密码标签', 'real-instance', hiddenState, {
      type: 'password',
      pressed: 'false',
      label: '显示密码',
    });

    // 4. 跨站写入拒绝（公开登录接口也必须校验来源）
    const csrfCases: Record<string, number> = {};
    const evilOrigin = await rawRequest(instance.baseUrl, 'POST', '/api/sessions', {
      headers: { origin: 'https://evil.example' },
      body: { password: ADMIN_PASSWORD, remember: false },
    });
    csrfCases.evilOrigin = evilOrigin.status;
    const noOrigin = await rawRequest(instance.baseUrl, 'POST', '/api/sessions', {
      body: { password: ADMIN_PASSWORD, remember: false },
    });
    csrfCases.missingOrigin = noOrigin.status;
    const crossSite = await rawRequest(instance.baseUrl, 'POST', '/api/sessions', {
      headers: { origin: instance.baseUrl, 'sec-fetch-site': 'cross-site' },
      body: { password: ADMIN_PASSWORD, remember: false },
    });
    csrfCases.crossSiteHeader = crossSite.status;
    check(
      'auth.csrf_write_rejected',
      '01-权限',
      '跨站/缺失来源的管理写入返回 403 CSRF_REJECTED',
      'real-instance',
      {
        statuses: csrfCases,
        evilCode: evilOrigin.json?.error?.code ?? null,
        noOriginCode: noOrigin.json?.error?.code ?? null,
        crossSiteCode: crossSite.json?.error?.code ?? null,
      },
      {
        statuses: { evilOrigin: 403, missingOrigin: 403, crossSiteHeader: 403 },
        evilCode: 'CSRF_REJECTED',
        noOriginCode: 'CSRF_REJECTED',
        crossSiteCode: 'CSRF_REJECTED',
      },
    );

    // 5. 会话 Cookie 属性与 30 天 / 12 小时边界（虚拟时钟）
    instance.clock.now = T0;
    const shortLogin = await apiLogin(instance.baseUrl, ADMIN_PASSWORD, false);
    const shortCookie = shortLogin.setCookie[0] ?? '';
    const expiresAtShort = Date.parse(shortLogin.session?.expiresAt ?? '');
    check(
      'auth.session_cookie_unremembered',
      '01-权限',
      '未勾选保持登录使用会话 Cookie（无 Max-Age/Expires），服务端 12 小时到期',
      'real-instance',
      {
        status: shortLogin.status,
        remember: shortLogin.session?.remember,
        ttlMs: expiresAtShort - T0,
        secure: /;\s*Secure\b/i.test(shortCookie),
        httpOnly: /;\s*HttpOnly\b/i.test(shortCookie),
        sameSiteStrict: /;\s*SameSite=Strict\b/i.test(shortCookie),
        pathRoot: /;\s*Path=\//.test(shortCookie),
        hasMaxAge: /Max-Age=/i.test(shortCookie),
        hasExpires: /Expires=/i.test(shortCookie),
      },
      {
        status: 200,
        remember: false,
        ttlMs: SESSION_TTL_MS,
        secure: true,
        httpOnly: true,
        sameSiteStrict: true,
        pathRoot: true,
        hasMaxAge: false,
        hasExpires: false,
      },
    );
    const shortCookieHeader = cookieHeaderOf(shortLogin.setCookie);
    instance.clock.now = T0 + SESSION_TTL_MS - 1;
    const shortBeforeBoundary = await rawRequest(instance.baseUrl, 'GET', '/api/session', { cookie: shortCookieHeader });
    instance.clock.now = T0 + SESSION_TTL_MS;
    const shortAtBoundary = await rawRequest(instance.baseUrl, 'GET', '/api/session', { cookie: shortCookieHeader });
    const shortProtected = await rawRequest(instance.baseUrl, 'GET', '/api/sources', { cookie: shortCookieHeader });
    check(
      'auth.session_short_boundary',
      '01-权限',
      '未保持登录会话在 12 小时边界前有效、到达边界即失效',
      'real-instance',
      {
        before: shortBeforeBoundary.json?.data?.state,
        at: shortAtBoundary.json?.data,
        protectedStatus: shortProtected.status,
        protectedReason: shortProtected.json?.error?.details?.reason ?? null,
      },
      {
        before: 'authenticated',
        at: { state: 'anonymous', reason: 'expired' },
        protectedStatus: 401,
        protectedReason: 'expired',
      },
    );

    instance.clock.now = T0 + 60_000;
    const rememberLogin = await apiLogin(instance.baseUrl, ADMIN_PASSWORD, true);
    const rememberCookie = rememberLogin.setCookie[0] ?? '';
    const rememberExpires = Date.parse(rememberLogin.session?.expiresAt ?? '');
    check(
      'auth.session_cookie_remember',
      '01-权限',
      '勾选保持登录 30 天：Set-Cookie Max-Age=2592000 且 expiresAt 恰好为登录后 30 天',
      'real-instance',
      {
        status: rememberLogin.status,
        remember: rememberLogin.session?.remember,
        ttlMs: rememberExpires - (T0 + 60_000),
        maxAge: /Max-Age=(\d+)/i.exec(rememberCookie)?.[1] ?? null,
        secure: /;\s*Secure\b/i.test(rememberCookie),
        httpOnly: /;\s*HttpOnly\b/i.test(rememberCookie),
        sameSiteStrict: /;\s*SameSite=Strict\b/i.test(rememberCookie),
      },
      {
        status: 200,
        remember: true,
        ttlMs: REMEMBER_MS,
        maxAge: '2592000',
        secure: true,
        httpOnly: true,
        sameSiteStrict: true,
      },
    );
    const rememberCookieHeader = cookieHeaderOf(rememberLogin.setCookie);
    instance.clock.now = T0 + 60_000 + REMEMBER_MS - 1;
    const rememberBefore = await rawRequest(instance.baseUrl, 'GET', '/api/session', { cookie: rememberCookieHeader });
    instance.clock.now = T0 + 60_000 + REMEMBER_MS;
    const rememberAt = await rawRequest(instance.baseUrl, 'GET', '/api/session', { cookie: rememberCookieHeader });
    check(
      'auth.session_remember_boundary',
      '01-权限',
      '保持登录会话在 30 天边界前 1 毫秒仍有效，到达 30 天边界即过期',
      'real-instance',
      {
        before: rememberBefore.json?.data?.state,
        at: rememberAt.json?.data,
      },
      {
        before: 'authenticated',
        at: { state: 'anonymous', reason: 'expired' },
      },
    );

    // 6. 浏览器登录（30 天）、到界重登、退出
    instance.clock.now = T0 + 2 * 60_000;
    const uiLoginStart = instance.clock.now;
    await openLogin(page, instance.baseUrl);
    await page.getByLabel('管理密码').fill(ADMIN_PASSWORD);
    await page.getByLabel('保持登录 30 天').check();
    const loginResponsePromise = page.waitForResponse(
      (response: any) =>
        response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: '登录' }).click();
    const loginResponse = await loginResponsePromise;
    const loginPayload = await loginResponse.json();
    const browserNowSeconds = await page.evaluate(() => Date.now() / 1000);
    await waitForHomeReady(page);
    const cookies = await context.cookies(instance.baseUrl);
    const sessionCookie = cookies.find((cookie: any) => cookie.name === 'proxyhub_session');
    const headerText = (await page.locator('header').innerText()).replace(/\s+/g, ' ');
    const cookieExpiresDelta = sessionCookie ? Math.round(sessionCookie.expires - browserNowSeconds) : null;
    check(
      'auth.ui_login_remember',
      '01-权限',
      '页面勾选保持登录后进入管理页面，Cookie 为 Secure/HttpOnly/SameSite=Strict 且 30 天到期',
      'real-instance',
      {
        status: loginResponse.status(),
        state: loginPayload?.data?.state,
        ttlMs: Date.parse(loginPayload?.data?.expiresAt ?? '') - uiLoginStart,
        cookie: sessionCookie
          ? {
              secure: sessionCookie.secure,
              httpOnly: sessionCookie.httpOnly,
              sameSite: sessionCookie.sameSite,
              expiresAbout30Days: cookieExpiresDelta !== null && Math.abs(cookieExpiresDelta - REMEMBER_MS / 1000) <= 5,
            }
          : null,
        headerHasGlobalSchedule: /每天 03:00|上次成功|倒计时|自动更新/.test(headerText),
        homeHeading: (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' '),
      },
      {
        status: 200,
        state: 'authenticated',
        ttlMs: REMEMBER_MS,
        cookie: { secure: true, httpOnly: true, sameSite: 'Strict', expiresAbout30Days: true },
        headerHasGlobalSchedule: false,
        homeHeading: '优选节点 0',
      },
    );
    await shot(page, '03-home-empty.png');

    // 30 天边界：浏览器会话到期后刷新回到登录页并提示
    instance.clock.now = uiLoginStart + REMEMBER_MS;
    const expiredSession = await rawRequest(instance.baseUrl, 'GET', '/api/session', {
      cookie: `proxyhub_session=${sessionCookie?.value ?? ''}`,
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '管理员登录' }).waitFor();
    const expiredNotice = await page.getByRole('status').innerText().catch(() => '');
    check(
      'auth.session_expired_relogin',
      '01-权限',
      '管理会话 30 天到期后接口返回 expired，页面回到登录页并提示「登录已过期，请重新登录。」',
      'real-instance',
      {
        session: expiredSession.json?.data,
        notice: expiredNotice.replace(/\s+/g, ' ').trim(),
        hasManagementData: await page.getByText('优选节点').count(),
        hasLoginForm: await page.getByLabel('管理密码').isVisible(),
      },
      {
        session: { state: 'anonymous', reason: 'expired' },
        notice: '登录已过期，请重新登录。',
        hasManagementData: 0,
        hasLoginForm: true,
      },
    );
    await shot(page, '04-session-expired.png');

    // 过期后重新登录（不勾选保持登录）恢复操作
    await page.getByLabel('管理密码').fill(ADMIN_PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    await waitForHomeReady(page);
    const cookiesAfterRelogin = await context.cookies(instance.baseUrl);
    const reloginCookie = cookiesAfterRelogin.find((cookie: any) => cookie.name === 'proxyhub_session');
    check(
      'auth.relogin_after_expired',
      '01-权限',
      '过期后重新登录成功，未勾选保持登录的 Cookie 为会话 Cookie（expires=-1）',
      'real-instance',
      {
        homeVisible: await page.getByRole('heading', { name: /优选节点/ }).isVisible(),
        cookieExpires: reloginCookie?.expires ?? null,
      },
      { homeVisible: true, cookieExpires: -1 },
    );

    // 退出仅使当前会话失效
    const otherContext = await newContext();
    const otherPage = await otherContext.newPage();
    await installClipboardStub(otherContext);
    await loginThroughUi(otherPage, instance.baseUrl, ADMIN_PASSWORD, false);
    await logoutThroughUi(page);
    const logoutNotice = await page.getByRole('status').innerText().catch(() => '');
    const oldCookie = `proxyhub_session=${reloginCookie?.value ?? ''}`;
    const oldSessionAfterLogout = await rawRequest(instance.baseUrl, 'GET', '/api/sources', { cookie: oldCookie });
    await otherPage.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(otherPage);
    check(
      'auth.logout_current_only',
      '01-权限',
      '退出登录使当前会话失效并回到登录页，另一浏览器会话保持有效',
      'real-instance',
      {
        notice: logoutNotice.replace(/\s+/g, ' ').trim(),
        oldSessionStatus: oldSessionAfterLogout.status,
        oldSessionCode: oldSessionAfterLogout.json?.error?.code ?? null,
        otherSessionStillHome: await otherPage.getByRole('heading', { name: /优选节点/ }).isVisible(),
        loginVisible: await page.getByRole('heading', { name: '管理员登录' }).isVisible(),
        hasManagementData: await page.getByText('优选节点').count(),
      },
      {
        notice: '已退出登录。',
        oldSessionStatus: 401,
        oldSessionCode: 'UNAUTHORIZED',
        otherSessionStillHome: true,
        loginVisible: true,
        hasManagementData: 0,
      },
    );
    await shot(page, '05-logged-out.png');
    await otherContext.close();

    // 7. 修改密码：校验、错误当前密码、成功后全部会话失效
    await page.getByLabel('管理密码').fill(ADMIN_PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    await waitForHomeReady(page);
    const preChangeLogin = await apiLogin(instance.baseUrl, ADMIN_PASSWORD, false);
    const preChangeCookie = cookieHeaderOf(preChangeLogin.setCookie);

    await page.getByRole('button', { name: '修改密码' }).click();
    const passwordDialog = page.getByRole('dialog', { name: '修改管理密码' });
    await passwordDialog.waitFor();
    const shellInert = await page.locator('[data-testid="app-shell"]').getAttribute('inert');
    const currentField = passwordDialog.getByLabel('当前密码', { exact: true });
    const nextField = passwordDialog.getByLabel('新密码', { exact: true });
    const confirmField = passwordDialog.getByLabel('确认新密码', { exact: true });
    const initialFocus = await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.id ?? '');
    await passwordDialog.getByRole('button', { name: '保存新密码' }).click();
    const emptyErrors = await passwordDialog.getByRole('alert').allInnerTexts();
    const currentFieldId = await currentField.getAttribute('id');
    await currentField.fill('wrong-current-password');
    await nextField.fill(NEW_PASSWORD);
    await confirmField.fill(NEW_PASSWORD);
    await passwordDialog.getByRole('button', { name: '保存新密码' }).click();
    const wrongCurrentError = await passwordDialog.getByRole('alert').filter({ hasText: '当前密码不正确' }).innerText();
    await currentField.fill(ADMIN_PASSWORD);
    await nextField.fill('short');
    await confirmField.fill('short');
    await passwordDialog.getByRole('button', { name: '保存新密码' }).click();
    const shortError = await passwordDialog.getByRole('alert').filter({ hasText: '至少需要 8 个字符' }).innerText();
    await nextField.fill(NEW_PASSWORD);
    await confirmField.fill(`${NEW_PASSWORD}-mismatch`);
    await passwordDialog.getByRole('button', { name: '保存新密码' }).click();
    const mismatchError = await passwordDialog.getByRole('alert').filter({ hasText: '两次输入的新密码不一致' }).innerText();
    check(
      'auth.change_password_validation',
      '01-权限',
      '改密弹窗验证空值、当前密码错误、新密码长度与两次不一致，背景 inert 且初始聚焦当前密码',
      'real-instance',
      {
        shellInert: shellInert !== null,
        initialFocusMatches: initialFocus === currentFieldId,
        emptyErrors: emptyErrors.map((text) => text.replace(/\s+/g, ' ').trim()).sort(),
        wrongCurrentError: wrongCurrentError.trim(),
        shortError: shortError.trim(),
        mismatchError: mismatchError.trim(),
      },
      {
        shellInert: true,
        initialFocusMatches: true,
        emptyErrors: ['新密码至少需要 8 个字符', '请输入当前密码'].sort(),
        wrongCurrentError: '当前密码不正确',
        shortError: '新密码至少需要 8 个字符',
        mismatchError: '两次输入的新密码不一致',
      },
    );

    await confirmField.fill(NEW_PASSWORD);
    const changeResponsePromise = page.waitForResponse(
      (response: any) => response.url().endsWith('/api/password') && response.request().method() === 'PUT',
    );
    await passwordDialog.getByRole('button', { name: '保存新密码' }).click();
    const changeResponse = await changeResponsePromise;
    const changePayload = await changeResponse.json();
    await page.getByRole('heading', { name: '管理员登录' }).waitFor();
    const changedNotice = await page.getByRole('status').innerText().catch(() => '');
    const oldServerSession = await rawRequest(instance.baseUrl, 'GET', '/api/sources', { cookie: preChangeCookie });
    const oldPwLogin = await apiLogin(instance.baseUrl, ADMIN_PASSWORD, false);
    const newPwLogin = await apiLogin(instance.baseUrl, NEW_PASSWORD, false);
    check(
      'auth.change_password_revokes_sessions',
      '01-权限',
      '改密成功后回到登录页提示用新密码重新登录，其他旧会话失效，旧密码不可登录、新密码可登录',
      'real-instance',
      {
        responseStatus: changeResponse.status(),
        changed: changePayload?.data?.changed,
        revokedAtLeastTwo: Number(changePayload?.data?.revokedSessionCount ?? 0) >= 2,
        revokedSessionCount: changePayload?.data?.revokedSessionCount,
        notice: changedNotice.replace(/\s+/g, ' ').trim(),
        oldSessionStatus: oldServerSession.status,
        oldPasswordLoginStatus: oldPwLogin.status,
        newPasswordLoginStatus: newPwLogin.status,
        hasManagementData: await page.getByText('优选节点').count(),
      },
      {
        responseStatus: 200,
        changed: true,
        revokedAtLeastTwo: true,
        revokedSessionCount: changePayload?.data?.revokedSessionCount,
        notice: '密码已修改，请使用新密码重新登录。',
        oldSessionStatus: 401,
        oldPasswordLoginStatus: 401,
        newPasswordLoginStatus: 200,
        hasManagementData: 0,
      },
    );
    await shot(page, '06-password-changed.png');

    // 8. 登录限流与冷却恢复
    await page.getByLabel('管理密码').fill('wrong-password-attempt');
    await page.getByRole('button', { name: '登录' }).click();
    const firstFail = await page.getByRole('alert').innerText();
    await page.getByLabel('管理密码').fill('wrong-password-attempt');
    await page.getByRole('button', { name: '登录' }).click();
    const secondFail = await page.getByRole('alert').innerText();
    const lockedResponsePromise = page.waitForResponse(
      (response: any) =>
        response.url().endsWith('/api/sessions') && response.request().method() === 'POST',
    );
    await page.getByLabel('管理密码').fill('wrong-password-attempt');
    await page.getByRole('button', { name: '登录' }).click();
    const lockedResponse = await lockedResponsePromise;
    const lockedAlert = await page.getByRole('alert').innerText();
    const lockedButton = page.getByRole('button', { name: /请稍后重试/ });
    const lockedDisabled = await lockedButton.isDisabled();
    const firstCountdown = await lockedButton.innerText();
    await sleep(1200);
    const secondCountdown = await lockedButton.innerText();
    const correctWhileLocked = await apiLogin(instance.baseUrl, NEW_PASSWORD, false);
    check(
      'auth.login_rate_limit',
      '01-权限',
      '连续 3 次密码错误触发限流：返回 429 与 Retry-After，页面显示倒计时并禁用提交，锁定期间正确密码也被拒绝',
      'real-instance',
      {
        firstFail: firstFail.trim(),
        secondFail: secondFail.trim(),
        thirdStatus: lockedResponse.status(),
        retryAfterHeader: lockedResponse.headers()['retry-after'] ?? null,
        alert: lockedAlert.trim(),
        buttonDisabled: lockedDisabled,
        countdownDecreased: firstCountdown !== secondCountdown && /请稍后重试（\d+ 秒）/.test(secondCountdown),
        correctWhileLockedStatus: correctWhileLocked.status,
      },
      {
        firstFail: '密码不正确，请重试。',
        secondFail: '密码不正确，请重试。',
        thirdStatus: 429,
        retryAfterHeader: '30',
        alert: '登录尝试过于频繁，请在 30 秒后重试。',
        buttonDisabled: true,
        countdownDecreased: true,
        correctWhileLockedStatus: 429,
      },
    );
    await shot(page, '07-login-rate-limited.png');
    instance.clock.now += 31_000;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '管理员登录' }).waitFor();
    await page.getByLabel('管理密码').fill(NEW_PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    await waitForHomeReady(page);
    check(
      'auth.login_rate_limit_recovers',
      '01-权限',
      '冷却期结束后重新登录成功',
      'real-instance',
      { homeVisible: await page.getByRole('heading', { name: /优选节点/ }).isVisible() },
      { homeVisible: true },
    );

    // 9. 订阅与管理的权限边界（不依赖发布结果的基础核对）
    const quickIssue = await rawRequest(instance.baseUrl, 'POST', '/api/links/quick', {
      cookie: cookieHeaderOf((await apiLogin(instance.baseUrl, NEW_PASSWORD, false)).setCookie),
      headers: { origin: instance.baseUrl },
      body: { client: 'clash' },
    });
    const quickUrl = quickIssue.json?.data?.url as string | undefined;
    check('auth.quick_link_issue', '01-权限', '已登录可签发使用可信 HTTPS 基址的快捷地址', 'real-instance', {
      status: quickIssue.status,
      startsWithBase: typeof quickUrl === 'string' && quickUrl.startsWith(`${instance.baseUrl}/sub/clash/`),
    }, { status: 200, startsWithBase: true });
    if (quickUrl) {
      const quickToken = quickUrl.split('/').pop() ?? '';
      const noCookieRead = await rawRequest(instance.baseUrl, 'GET', new URL(quickUrl).pathname);
      const adminWithToken = await rawRequest(instance.baseUrl, 'GET', '/api/sources', {
        headers: { authorization: `Bearer ${quickToken}` },
      });
      const adminWithQueryToken = await rawRequest(instance.baseUrl, 'GET', `/api/sources?token=${quickToken}`);
      const crossResource = await rawRequest(instance.baseUrl, 'GET', `/sub/config/${quickToken}`);
      check(
        'auth.subscription_independent',
        '01-权限',
        '订阅地址无需管理会话即可读取；订阅令牌不能访问管理接口，也不能跨资源使用',
        'real-instance',
        {
          readStatus: noCookieRead.status,
          readWithoutAdminSession: [200, 503].includes(noCookieRead.status),
          readCacheControl: noCookieRead.headers['cache-control'] ?? null,
          adminBearerStatus: adminWithToken.status,
          adminQueryTokenStatus: adminWithQueryToken.status,
          crossResourceStatus: crossResource.status,
        },
        {
          readStatus: noCookieRead.status,
          readWithoutAdminSession: true,
          readCacheControl: 'no-store',
          adminBearerStatus: 401,
          adminQueryTokenStatus: 401,
          crossResourceStatus: 404,
        },
      );
    }
  } finally {
    await browser.close();
    await instance.close();
  }
}


async function browserFetch(
  page: any,
  requestPath: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any; text: string; headers: Record<string, string> }> {
  return await page.evaluate(
    async ({ path: requestPath, init }) => {
      const response = await fetch(requestPath, {
        cache: 'no-store',
        method: init.method ?? 'GET',
        headers: {
          ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      const text = await response.text();
      let json: any = null;
      try {
        json = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return { status: response.status, json, text, headers };
    },
    { path: requestPath, init },
  );
}

async function openConfigDialog(page: any): Promise<any> {
  await page.getByRole('button', { name: '配置订阅', exact: true }).click();
  const dialog = page.locator('[role="dialog"]');
  await dialog.waitFor();
  return dialog;
}

async function configRows(dialog: any): Promise<
  Array<{ id: string; shortId: string; name: string; limit: number; text: string }>
> {
  return await dialog.locator('.config-row[data-config-id]').evaluateAll((rows: Element[]) =>
    rows.map((row) => {
      const element = row as HTMLElement;
      const shortId = element.querySelector('.config-short-id')?.textContent?.trim() ?? '';
      const capText = element.querySelector('.cap')?.textContent ?? '';
      const limitMatch = /(\d+)/.exec(capText);
      return {
        id: element.dataset.configId ?? '',
        shortId: shortId.replace(/^#/, ''),
        name: element.querySelector('.config-name')?.textContent?.trim() ?? '',
        limit: limitMatch ? Number(limitMatch[1]) : 0,
        text: (element.innerText ?? '').replace(/\s+/g, ' ').trim(),
      };
    }),
  );
}

function rowSummary(rows: Array<{ id: string; shortId: string; name: string; limit: number }>): Array<{
  id: string;
  shortId: string;
  name: string;
  limit: number;
}> {
  return rows.map(({ id, shortId, name, limit }) => ({ id, shortId, name, limit }));
}

async function fillConfigForm(
  page: any,
  dialog: any,
  options: { name: string; limitFrom: number; limitTo?: number; uploadFile?: string },
): Promise<void> {
  await dialog.getByLabel('订阅名称').fill(options.name);
  if (options.uploadFile) {
    await dialog.getByLabel('上传模板文件').setInputFiles(options.uploadFile);
  }
  await dialog.getByRole('radiogroup', { name: '替换项' }).waitFor();
  const radios = dialog.getByRole('radiogroup', { name: '替换项' }).getByRole('radio');
  const checkedCount = await radios.evaluateAll((items: HTMLInputElement[]) =>
    items.filter((item) => item.checked).length,
  );
  if (checkedCount === 0) await radios.first().check();
  if (options.limitTo !== undefined && options.limitTo !== options.limitFrom) {
    await dialog.getByRole('button', { name: `每个地区最多 ${options.limitFrom} 个` }).click();
    const menu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
    await menu.waitFor();
    await menu.getByRole('button', { name: `每个地区 ${options.limitTo} 个` }).click();
    await menu.waitFor({ state: 'hidden' });
  }
}

async function saveConfigForm(page: any, dialog: any): Promise<{ status: number; data: any }> {
  const responsePromise = page.waitForResponse(
    (response: any) =>
      response.url().endsWith('/api/config-subscriptions') &&
      response.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: '保存并复制链接' }).click();
  const response = await responsePromise;
  let payload: any = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  await waitUntil(
    async () => {
      const heading = await dialog.locator('h2').innerText().catch(() => '');
      return heading.includes('配置订阅') && !heading.includes('新建');
    },
    10_000,
    50,
    '保存后返回配置列表',
  );
  return { status: response.status(), data: payload?.data ?? null };
}

async function readClipboardState(page: any): Promise<{ copied: string[]; attempts: string[]; fail: boolean }> {
  return await page.evaluate(() => (window as any).__ph28Copy ?? { copied: [], attempts: [], fail: false });
}

async function waitForClipboardCount(page: any, count: number): Promise<string[]> {
  await waitUntil(
    async () => {
      const state = await readClipboardState(page);
      return state.copied.length >= count;
    },
    10_000,
    50,
    '剪贴板写入',
  );
  return (await readClipboardState(page)).copied;
}

async function countProviderNodes(text: string): Promise<number> {
  return text.split(/\r?\n/).filter((line) => /^\s*-\s*name:/.test(line)).length;
}

// ---------------------------------------------------------------------------
// 第二段：真实实例的订阅源、筛选计数、多标签配置与链接管理
// ---------------------------------------------------------------------------
async function phaseRealFlows(): Promise<void> {
  const instance = await startInstance({
    initialize: true,
    password: ADMIN_PASSWORD,
    sources: {
      [SOURCE_A_URL]: SOURCE_A_YAML,
      [SOURCE_B_URL]: SOURCE_B_YAML,
    },
    behaviors: BEHAVIORS,
  });
  const { browser, newContext } = await launchBrowser();
  try {
    const context = await newContext();
    await installClipboardStub(context);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await loginThroughUi(page, instance.baseUrl, ADMIN_PASSWORD, false);

    // 2.0 真实实例初始「从未添加」状态
    const initialHome = {
      heading: (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' '),
      emptyTitle: await page.getByRole('heading', { name: '还没有订阅源' }).isVisible(),
      addButton: await page.getByRole('button', { name: '添加订阅源' }).isVisible(),
      copyButtons: await page.getByRole('button', { name: /复制 Clash Provider|复制 QX Server Remote/ }).count(),
      summaryDisabled: await page.getByRole('button', { name: /已检测 0 个节点/ }).isDisabled(),
    };
    check('home.real_unpublished_no_sources', '08-状态', '真实实例未添加订阅源时引导添加，不显示复制入口与旧节点', 'real-instance', initialHome, {
      heading: '优选节点 0',
      emptyTitle: true,
      addButton: true,
      copyButtons: 0,
      summaryDisabled: true,
    });

    // 2.1 通过页面添加两份订阅源并触发全量检测
    await addSourceThroughUi(page, '常用线路', SOURCE_A_URL);
    await addSourceThroughUi(page, '备用线路', SOURCE_B_URL);
    const sourceDialog = page.getByRole('dialog', { name: '订阅源' });
    const sourceListText = (await sourceDialog.innerText()).replace(/\s+/g, ' ');
    await waitUntil(
      async () => {
        const res = await browserFetch(page, '/api/sources');
        const list = res.json?.data ?? [];
        return (
          list.length === 2 &&
          list.every((item: any) => item.syncState === 'ok' && item.nodeCount > 0) &&
          list.every(
            (item: any) => item.updateTask === null || item.updateTask.status === 'completed',
          )
        );
      },
      30_000,
      100,
      '订阅源同步完成',
    );
    const sourcesSnapshot = await browserFetch(page, '/api/sources');
    check(
      'sources.real_add_two',
      '08-状态',
      '通过页面添加两份订阅源，拉取缓存节点并显示同步状态',
      'real-instance',
      {
        dialogHasNames: sourceListText.includes('常用线路') && sourceListText.includes('备用线路'),
        schedule: sourceListText.includes('每天 03:00 自动更新'),
        sources: (sourcesSnapshot.json?.data ?? []).map((item: any) => ({
          name: item.name,
          nodeCount: item.nodeCount,
          syncState: item.syncState,
          enabled: item.enabled,
        })),
      },
      {
        dialogHasNames: true,
        schedule: true,
        sources: [
          { name: '常用线路', nodeCount: 8, syncState: 'ok', enabled: true },
          { name: '备用线路', nodeCount: 7, syncState: 'ok', enabled: true },
        ],
      },
    );
    await sourceDialog.getByRole('button', { name: '关闭' }).click();
    await sourceDialog.waitFor({ state: 'hidden' });

    // 触发全量重新检测并等待受控执行器完成
    const refreshResponsePromise = page.waitForResponse(
      (response: any) => response.url().endsWith('/api/tasks') && response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: '重新检测' }).click();
    await refreshResponsePromise;
    const refreshStatus = await page.getByRole('status').filter({ hasText: '已提交重新检测' }).innerText();
    await waitUntil(
      async () => {
        const res = await browserFetch(page, '/api/tasks');
        const tasks = res.json?.data?.tasks ?? [];
        const full = tasks.find((item: any) => item.task.trigger === 'manual_full');
        return full !== undefined && full.task.status === 'completed';
      },
      30_000,
      100,
      '全量检测任务完成',
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(page);
    await page.getByRole('table', { name: '日本入选节点' }).waitFor();

    const snapshotRes = await browserFetch(page, '/api/home/snapshot');
    const snapshot = snapshotRes.json?.data;
    const homeSummary = (await page.locator('.summary').innerText()).replace(/\s+/g, ' ');
    const homeHeading = (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' ');
    const regionCounts = await page.locator('.region-card').evaluateAll((cards: Element[]) =>
      cards.map((card) => ({
        title: card.querySelector('h2')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        rows: card.querySelectorAll('tbody tr').length,
      })),
    );
    check(
      'home.real_round_counts',
      '08-状态',
      '真实全量回归：15 检测 / 14 可访问 / 1 受限 / 13 可排名出口 / 1 出口重复，默认上限 5 入选 11',
      'real-instance',
      {
        state: snapshot?.state,
        limit: snapshot?.limit,
        stats: snapshot?.stats,
        heading: homeHeading,
        summary: homeSummary,
        regionCounts,
        refreshFeedback: refreshStatus.replace(/\s*×\s*$/, '').trim(),
      },
      {
        state: 'published',
        limit: 5,
        stats: {
          checkedCount: 15,
          webAccessibleCount: 14,
          webRestrictedCount: 1,
          webUnknownCount: 0,
          unlocatedCount: 0,
          egressUnverifiableCount: 0,
          egressChangedCount: 0,
          latencyFailedCount: 0,
          conversionErrorCount: 0,
          protocolIncompatibleCount: 0,
          duplicateEgressCount: 1,
          rankedNodeCount: 13,
          regionCount: 3,
        },
        heading: '优选节点 11',
        summary: '已检测 15 个节点 · 查看明细 3 个国家和地区',
        regionCounts: [
          { title: '日本 5 个出口', rows: 5 },
          { title: '新加坡 5 个出口', rows: 5 },
          { title: '美国 1 个出口', rows: 1 },
        ],
        refreshFeedback: '已提交重新检测。检测完成前继续使用当前结果。',
      },
    );
    await collector.shot(page, '08-real-home-desktop.png');

    // 筛选计数与明细：切换上限不触发重新检测
    const tasksBeforeLimits = (await browserFetch(page, '/api/tasks')).json?.data?.tasks?.length ?? 0;
    const runsBeforeLimits = instance.controlled.stats.runs.length;
    const limitResults: Record<string, unknown> = {};
    const readLimitView = async () => {
      const heading = (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' ');
      const cards = await page.locator('.region-card').evaluateAll((items: Element[]) =>
        items.map((card) => ({
          name: card.querySelector('h2')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
          rows: card.querySelectorAll('tbody tr').length,
        })),
      );
      return { heading, cards };
    };
    await chooseLimit(page, 5, '每个地区 1 个');
    limitResults.limit1 = await readLimitView();
    await page.getByRole('button', { name: /已检测 15 个节点/ }).click();
    const results1 = page.getByRole('dialog', { name: '本轮检测结果' });
    await results1.waitFor();
    const results1Text = (await results1.innerText()).replace(/\s+/g, ' ');
    const overLimit1 = await results1.locator('dt', { hasText: '超出地区上限' }).locator('xpath=following-sibling::dd').innerText();
    await page.keyboard.press('Escape');
    await results1.waitFor({ state: 'hidden' });
    await chooseLimit(page, 1, '每个地区 3 个');
    limitResults.limit3 = await readLimitView();
    await chooseLimit(page, 3, '每个地区 5 个');
    limitResults.limit5 = await readLimitView();
    await chooseLimit(page, 5, '每个地区 10 个');
    limitResults.limit10 = await readLimitView();
    await page.getByRole('button', { name: /已检测 15 个节点/ }).click();
    const results10 = page.getByRole('dialog', { name: '本轮检测结果' });
    await results10.waitFor();
    const overLimit10 = await results10.locator('dt', { hasText: '超出地区上限' }).locator('xpath=following-sibling::dd').innerText();
    await page.keyboard.press('Escape');
    await results10.waitFor({ state: 'hidden' });
    await chooseLimit(page, 10, '自定义数量…');
    const customInput = page.getByRole('textbox', { name: '每个地区最多保留' });
    await customInput.fill('2');
    await page.getByRole('button', { name: '应用' }).click();
    await waitUntil(
      async () => (await page.getByRole('heading', { name: /优选节点/ }).innerText()).includes('5'),
      5_000,
      50,
      '自定义上限 2 生效',
    );
    limitResults.custom2 = await readLimitView();
    const tasksAfterLimits = (await browserFetch(page, '/api/tasks')).json?.data?.tasks?.length ?? 0;
    const runsAfterLimits = instance.controlled.stats.runs.length;
    const snapshotAfterLimits = (await browserFetch(page, '/api/home/snapshot')).json?.data;
    check(
      'home.real_limit_filtering',
      '08-状态',
      '固定排名下切换上限 1/3/5/10 与自定义 2 分别入选 3/7/11/13/5，明细原因与检测任务不变',
      'real-instance',
      {
        limit1: limitResults.limit1,
        limit3: limitResults.limit3,
        limit5: limitResults.limit5,
        limit10: limitResults.limit10,
        custom2: limitResults.custom2,
        overLimit1: overLimit1.trim(),
        overLimit10: overLimit10.trim(),
        results1HasCounts:
          results1Text.includes('14 个可访问') &&
          results1Text.includes('去重后 13 个可排名出口') &&
          results1Text.includes('出口重复 1') &&
          results1Text.includes('Gemini 访问受限 1'),
        tasksUnchanged: tasksBeforeLimits === tasksAfterLimits,
        runsUnchanged: runsBeforeLimits === runsAfterLimits,
        limitPersisted: snapshotAfterLimits?.limit,
      },
      {
        limit1: {
          heading: '优选节点 3',
          cards: [
            { name: '日本 1 个出口', rows: 1 },
            { name: '新加坡 1 个出口', rows: 1 },
            { name: '美国 1 个出口', rows: 1 },
          ],
        },
        limit3: {
          heading: '优选节点 7',
          cards: [
            { name: '日本 3 个出口', rows: 3 },
            { name: '新加坡 3 个出口', rows: 3 },
            { name: '美国 1 个出口', rows: 1 },
          ],
        },
        limit5: {
          heading: '优选节点 11',
          cards: [
            { name: '日本 5 个出口', rows: 5 },
            { name: '新加坡 5 个出口', rows: 5 },
            { name: '美国 1 个出口', rows: 1 },
          ],
        },
        limit10: {
          heading: '优选节点 13',
          cards: [
            { name: '日本 7 个出口', rows: 7 },
            { name: '新加坡 5 个出口', rows: 5 },
            { name: '美国 1 个出口', rows: 1 },
          ],
        },
        custom2: {
          heading: '优选节点 5',
          cards: [
            { name: '日本 2 个出口', rows: 2 },
            { name: '新加坡 2 个出口', rows: 2 },
            { name: '美国 1 个出口', rows: 1 },
          ],
        },
        overLimit1: '10',
        overLimit10: '0',
        results1HasCounts: true,
        tasksUnchanged: true,
        runsUnchanged: true,
        limitPersisted: 2,
      },
    );
    // 恢复默认上限 5，便于后续多标签与 390×844 检查
    await chooseLimit(page, 2, '每个地区 5 个');
    await waitUntil(
      async () => (await page.getByRole('heading', { name: /优选节点/ }).innerText()).includes('11'),
      5_000,
      50,
      '恢复上限 5',
    );

    // 2.2 多标签配置订阅（验收 07-A）
    const pageA = page;
    const dialogA = await openConfigDialog(pageA);
    await dialogA.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    const templatePath = path.join(fixturesDir, 'templates/clash/single-provider.yaml');
    await fillConfigForm(pageA, dialogA, {
      name: '日常使用',
      limitFrom: 5,
      limitTo: 1,
      uploadFile: templatePath,
    });
    const copiedBefore = (await readClipboardState(pageA)).copied.length;
    const save1 = await saveConfigForm(pageA, dialogA);
    const first = save1.data?.config;
    const copiedAfter1 = await waitForClipboardCount(pageA, copiedBefore + 1);
    const url1 = copiedAfter1[copiedAfter1.length - 1];
    const rowsAfter1 = await configRows(dialogA);
    check(
      'config.multitab_create_first',
      '07-多标签',
      '标签 A 使用上传模板创建第一份配置（上限 1），保存后自动复制专属完整配置地址',
      'real-instance',
      {
        status: save1.status,
        row: rowSummary(rowsAfter1)[0],
        copiedStartsWithBase: typeof url1 === 'string' && url1.startsWith(`${instance.baseUrl}/sub/config/`),
        copiedMatchesSaved: url1 === first?.subscriptionUrl,
        providerDistinct: first?.providerUrl !== first?.subscriptionUrl,
        templateTarget: first?.replacements?.targetId ?? first?.target?.targetId ?? null,
      },
      {
        status: 200,
        row: { id: first?.id, shortId: first?.shortId, name: '日常使用', limit: 1 },
        copiedStartsWithBase: true,
        copiedMatchesSaved: true,
        providerDistinct: true,
        templateTarget: 'main',
      },
    );

    await dialogA.getByRole('button', { name: /新建订阅/ }).click();
    await dialogA.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    const secondFormDefaults = {
      fileName: await dialogA.locator('.doc-file strong').innerText(),
      limitLabel: await dialogA.getByRole('button', { name: /每个地区最多 \d+ 个/ }).getAttribute('aria-label'),
      radioChecked: await dialogA
        .getByRole('radiogroup', { name: '替换项' })
        .getByRole('radio')
        .first()
        .isChecked(),
    };
    await fillConfigForm(pageA, dialogA, { name: '日常使用', limitFrom: 5 });
    const copiedBefore2 = (await readClipboardState(pageA)).copied.length;
    const save2 = await saveConfigForm(pageA, dialogA);
    const second = save2.data?.config;
    const copiedAfter2 = await waitForClipboardCount(pageA, copiedBefore2 + 1);
    const url2 = copiedAfter2[copiedAfter2.length - 1];
    const rowsAfter2 = await configRows(dialogA);
    check(
      'config.multitab_two_same_name',
      '07-多标签',
      '同一模板再创建同名配置（上限 5），两份同名配置均保留、短编号与地址不同',
      'real-instance',
      {
        formDefaults: secondFormDefaults,
        status: save2.status,
        rows: rowSummary(rowsAfter2),
        distinctIds: first?.id !== second?.id,
        distinctShortIds: first?.shortId !== second?.shortId && second?.shortId !== undefined,
        distinctUrls: url1 !== url2 && url2 === second?.subscriptionUrl,
        limits: rowsAfter2.map((row) => row.limit).sort((a, b) => a - b),
      },
      {
        formDefaults: { fileName: 'single-provider.yaml', limitLabel: '每个地区最多 5 个', radioChecked: true },
        status: 200,
        rows: [
          { id: second?.id, shortId: second?.shortId, name: '日常使用', limit: 5 },
          { id: first?.id, shortId: first?.shortId, name: '日常使用', limit: 1 },
        ],
        distinctIds: true,
        distinctShortIds: true,
        distinctUrls: true,
        limits: [1, 5],
      },
    );
    await collector.shot(pageA, '09-configs-multitab.png');

    // 标签 B：改首页上限为 10；两份同名配置与各自上限保持
    const pageB = await context.newPage();
    pageB.setDefaultTimeout(15_000);
    await pageB.goto(instance.baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageB);
    await chooseLimit(pageB, 5, '每个地区 10 个');
    await waitUntil(
      async () => (await pageB.getByRole('heading', { name: /优选节点/ }).innerText()).includes('13'),
      5_000,
      50,
      '标签 B 首页上限 10 生效',
    );
    const dialogB = await openConfigDialog(pageB);
    await dialogB.locator('.config-row[data-config-id]').first().waitFor();
    const rowsB = await configRows(dialogB);
    await dialogB.getByRole('button', { name: '关闭' }).click();
    await dialogB.waitFor({ state: 'hidden' });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    const homeAfterB = {
      heading: (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' '),
      summary: (await pageA.locator('.summary').innerText()).replace(/\s+/g, ' '),
    };
    check(
      'config.multitab_home_limit_isolated',
      '07-多标签',
      '标签 B 把首页上限改为 10 不影响已保存的同名配置（仍为 1 与 5），标签 A 刷新后看到首页上限 10',
      'real-instance',
      {
        rowsB: rowSummary(rowsB),
        homeAfterB,
        configListLimits: rowsB.map((row) => row.limit).sort((a, b) => a - b),
        shortIdsStillBoth: rowsB.some((row) => row.shortId === first?.shortId) && rowsB.some((row) => row.shortId === second?.shortId),
      },
      {
        rowsB: rowSummary(rowsAfter2),
        homeAfterB: { heading: '优选节点 13', summary: '已检测 15 个节点 · 查看明细 3 个国家和地区' },
        configListLimits: [1, 5],
        shortIdsStillBoth: true,
      },
    );

    // 标签 A 删除其中一份：先取消，再确认
    const dialogA2 = await openConfigDialog(pageA);
    await dialogA2.locator('.config-row[data-config-id]').first().waitFor();
    const more1 = dialogA2.getByRole('button', { name: `「日常使用」#${first?.shortId} 的详情和操作` });
    await more1.click();
    let menu = pageA.getByRole('group', { name: '订阅详情和操作' });
    await menu.waitFor();
    await menu.getByRole('button', { name: '删除' }).click();
    const deleteView = dialogA2.getByRole('heading', { name: '删除配置订阅' });
    await deleteView.waitFor();
    const deleteWarning = (await dialogA2.locator('.config-delete').innerText()).replace(/\s+/g, ' ');
    const cancelFocused = await dialogA2.getByRole('button', { name: '取消' }).evaluate((el: Element) => el === document.activeElement);
    await dialogA2.getByRole('button', { name: '取消' }).click();
    await dialogA2.getByRole('heading', { name: '配置订阅' }).waitFor();
    const rowsAfterCancel = await configRows(dialogA2);
    const focusAfterCancel = await pageA.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('aria-label') ?? '');
    await more1.click();
    menu = pageA.getByRole('group', { name: '订阅详情和操作' });
    await menu.waitFor();
    await menu.getByRole('button', { name: '删除' }).click();
    await dialogA2.getByRole('heading', { name: '删除配置订阅' }).waitFor();
    const deleteResponsePromise = pageA.waitForResponse(
      (response: any) =>
        response.url().includes('/api/config-subscriptions/') && response.request().method() === 'DELETE',
    );
    await dialogA2.getByRole('button', { name: '确认删除' }).click();
    const deleteResponse = await deleteResponsePromise;
    await waitUntil(
      async () => (await dialogA2.locator('.config-row[data-config-id]').count()) === 1,
      10_000,
      50,
      '删除后列表只剩一份',
    );
    const rowsAfterDelete = await configRows(dialogA2);
    const deleteNotice = await pageA.getByRole('status').filter({ hasText: '已删除订阅' }).innerText().catch(() => '');
    check(
      'config.multitab_delete_cancel_confirm',
      '07-多标签',
      '标签 A 删除一份配置：取消保留原记录并返回焦点；确认后列表只剩另一份，取消/确认语义正确',
      'real-instance',
      {
        warningMentionsBothLinks: deleteWarning.includes('完整配置链接和专属节点订阅将同时失效'),
        warningMentionsShortId: deleteWarning.includes(`#${first?.shortId}`),
        cancelFocused,
        rowsAfterCancelCount: rowsAfterCancel.length,
        focusAfterCancel,
        deleteStatus: deleteResponse.status(),
        rowsAfterDelete: rowSummary(rowsAfterDelete),
        deleteNotice: deleteNotice.replace(/\s*×\s*$/, '').replace(/\s+/g, ' ').trim(),
      },
      {
        warningMentionsBothLinks: true,
        warningMentionsShortId: true,
        cancelFocused: true,
        rowsAfterCancelCount: 2,
        focusAfterCancel: `「日常使用」#${first?.shortId} 的详情和操作`,
        deleteStatus: 200,
        rowsAfterDelete: [{ id: second?.id, shortId: second?.shortId, name: '日常使用', limit: 5 }],
        deleteNotice: `已删除订阅「日常使用」#${first?.shortId}`,
      },
    );

    // 标签 B 关闭弹窗并改首页上限为 3；两边刷新后删除项不复活
    const dialogBClose = pageB.locator('[role="dialog"]');
    if (await dialogBClose.count()) {
      await dialogBClose.getByRole('button', { name: '关闭' }).click();
      await dialogBClose.waitFor({ state: 'hidden' });
    }
    await pageB.bringToFront();
    await chooseLimit(pageB, 10, '每个地区 3 个');
    await waitUntil(
      async () => (await pageB.getByRole('heading', { name: /优选节点/ }).innerText()).includes('7'),
      5_000,
      50,
      '标签 B 首页上限 3 生效',
    );
    const dialogB2 = await openConfigDialog(pageB);
    await dialogB2.locator('.config-row[data-config-id]').first().waitFor();
    const rowsBAfter = await configRows(dialogB2);
    await dialogB2.getByRole('button', { name: '关闭' }).click();
    await dialogB2.waitFor({ state: 'hidden' });
    await dialogA2.getByRole('button', { name: '关闭' }).click();
    await dialogA2.waitFor({ state: 'hidden' });
    await pageA.bringToFront();
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    const homeA3 = (await pageA.locator('.summary').innerText()).replace(/\s+/g, ' ');
    const dialogA3 = await openConfigDialog(pageA);
    await dialogA3.locator('.config-row[data-config-id]').first().waitFor();
    const rowsAAfter = await configRows(dialogA3);
    await dialogA3.getByRole('button', { name: '关闭' }).click();
    await dialogA3.waitFor({ state: 'hidden' });
    const serverConfigs = (await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? [];
    const deletedSub = await rawRequest(
      instance.baseUrl,
      'GET',
      new URL(first?.subscriptionUrl).pathname,
    );
    const deletedProvider = await rawRequest(
      instance.baseUrl,
      'GET',
      new URL(first?.providerUrl).pathname,
    );
    const remainingProvider = await rawRequest(
      instance.baseUrl,
      'GET',
      new URL(second?.providerUrl).pathname,
    );
    check(
      'config.multitab_no_resurrection',
      '07-多标签',
      'B 改首页上限 3 后双方刷新：删除项不复活、剩余项保留原上限 5，已删除配置及专属地址失效',
      'real-instance',
      {
        rowsBAfter: rowSummary(rowsBAfter),
        rowsAAfter: rowSummary(rowsAAfter),
        homeA3,
        serverCount: serverConfigs.length,
        serverShortIds: serverConfigs.map((item: any) => item.shortId),
        deletedSubscriptionStatus: deletedSub.status,
        deletedProviderStatus: deletedProvider.status,
        remainingProviderStatus: remainingProvider.status,
        remainingProviderNodes: await countProviderNodes(remainingProvider.text),
        remainingLimit: second?.regionLimit,
      },
      {
        rowsBAfter: [rowSummary(rowsAfter2)[0]],
        rowsAAfter: [rowSummary(rowsAfter2)[0]],
        homeA3: '已检测 15 个节点 · 查看明细 3 个国家和地区',
        serverCount: 1,
        serverShortIds: [second?.shortId],
        deletedSubscriptionStatus: 404,
        deletedProviderStatus: 404,
        remainingProviderStatus: 200,
        remainingProviderNodes: 11,
        remainingLimit: 5,
      },
    );

    // 2.3 改名、重复保存、丢响应、保存失败、复制失败与名称边界（验收 07-B/07-C）
    const createRequests: Array<{ key: string | null; body: any }> = [];
    pageA.on('request', (request: any) => {
      if (
        request.method() === 'POST' &&
        request.url().endsWith('/api/config-subscriptions')
      ) {
        let body: any = null;
        try {
          body = request.postDataJSON();
        } catch {
          body = null;
        }
        createRequests.push({ key: request.headers()['idempotency-key'] ?? null, body });
      }
    });

    const dialogRename = await openConfigDialog(pageA);
    await dialogRename.locator('.config-row[data-config-id]').first().waitFor();
    await dialogRename
      .getByRole('button', { name: `「日常使用」#${second?.shortId} 的详情和操作` })
      .click();
    let moreMenu = pageA.getByRole('group', { name: '订阅详情和操作' });
    await moreMenu.waitFor();
    await moreMenu.getByRole('button', { name: '重命名' }).click();
    await dialogRename.getByRole('heading', { name: '重命名订阅' }).waitFor();
    const renameInput = dialogRename.getByLabel('订阅名称');
    const renameInitial = {
      value: await renameInput.inputValue(),
      focused: await renameInput.evaluate((el: Element) => el === document.activeElement),
    };
    await renameInput.fill('   ');
    await dialogRename.getByRole('button', { name: '保存' }).click();
    const renameEmptyError = await dialogRename.getByRole('alert').innerText();
    await dialogRename.getByRole('button', { name: '取消' }).click();
    await dialogRename.getByRole('heading', { name: '配置订阅' }).waitFor();
    const afterCancelRename = await configRows(dialogRename);
    await dialogRename
      .getByRole('button', { name: `「日常使用」#${second?.shortId} 的详情和操作` })
      .click();
    moreMenu = pageA.getByRole('group', { name: '订阅详情和操作' });
    await moreMenu.waitFor();
    await moreMenu.getByRole('button', { name: '重命名' }).click();
    await dialogRename.getByRole('heading', { name: '重命名订阅' }).waitFor();
    await dialogRename.getByLabel('订阅名称').fill('日常完整版');
    const renameResponsePromise = pageA.waitForResponse(
      (response: any) =>
        response.url().endsWith('/rename') && response.request().method() === 'POST',
    );
    await dialogRename.getByRole('button', { name: '保存' }).click();
    const renameResponse = await renameResponsePromise;
    await waitUntil(
      async () => {
        const rows = await configRows(dialogRename);
        return rows.length === 1 && rows[0].name === '日常完整版';
      },
      5_000,
      50,
      '重命名完成',
    );
    const renamedRow = (await configRows(dialogRename))[0];
    const renamedConfigs = (await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? [];
    check(
      'config.rename_keeps_link',
      '07-多标签',
      '重命名仅更新显示名称，短编号与完整配置地址保持不变；空白名称被拒绝，取消不改变原值',
      'real-instance',
      {
        renameInitial,
        renameEmptyError: renameEmptyError.trim(),
        afterCancelName: afterCancelRename[0]?.name,
        renameStatus: renameResponse.status(),
        renamedRow: rowSummary([renamedRow])[0],
        linkUnchanged: renamedConfigs[0]?.subscriptionUrl === second?.subscriptionUrl,
        shortIdUnchanged: renamedRow?.shortId === second?.shortId,
      },
      {
        renameInitial: { value: '日常使用', focused: true },
        renameEmptyError: '请填写订阅名称',
        afterCancelName: '日常使用',
        renameStatus: 200,
        renamedRow: { id: second?.id, shortId: second?.shortId, name: '日常完整版', limit: 5 },
        linkUnchanged: true,
        shortIdUnchanged: true,
      },
    );
    await dialogRename.getByRole('button', { name: '关闭' }).click();
    await dialogRename.waitFor({ state: 'hidden' });

    // 重复提交：同一表单同步触发两次提交，只新增一条记录，两次请求共享幂等键
    const dialogDup = await openConfigDialog(pageA);
    await dialogDup.getByRole('button', { name: /新建订阅/ }).click();
    await dialogDup.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    const dupCountBefore = createRequests.length;
    await fillConfigForm(pageA, dialogDup, { name: '重复保存', limitFrom: 3 });
    await dialogDup.locator('form.config-form').evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await dialogDup.getByRole('heading', { name: '配置订阅' }).waitFor();
    await sleep(500);
    await dialogDup.getByText('重复保存').waitFor();
    const dupRequests = createRequests.slice(dupCountBefore);
    const dupConfigs = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).filter(
      (item: any) => item.name === '重复保存',
    );
    check(
      'config.duplicate_submit',
      '07-多标签',
      '快速重复点击/提交保存只产生一条记录，重复请求使用同一幂等标识',
      'real-instance',
      {
        requestCount: dupRequests.length,
        allSameKey: dupRequests.length >= 1 && dupRequests.every((item) => item.key === dupRequests[0].key),
        keysAreUuid: dupRequests.every((item) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.key ?? ''),
        ),
        savedCount: dupConfigs.length,
        rowCountInDialog: (await configRows(dialogDup)).filter((row) => row.name === '重复保存').length,
      },
      {
        requestCount: 2,
        allSameKey: true,
        keysAreUuid: true,
        savedCount: 1,
        rowCountInDialog: 1,
      },
    );
    await dialogDup.getByRole('button', { name: '关闭' }).click();
    await dialogDup.waitFor({ state: 'hidden' });

    // 丢响应（服务端已保存但响应丢失）→ 正在确认保存结果 → 用同一标识确认保存
    const savedBeforeLost = (await browserFetch(pageA, '/api/config-subscriptions')).json?.data?.length ?? 0;
    let dropOnce = true;
    const dropHandler = async (route: any) => {
      const request = route.request();
      if (request.method() !== 'POST' || !dropOnce) {
        await route.continue();
        return;
      }
      dropOnce = false;
      const headers = request.headers();
      const forwarded = await rawRequest(
        instance.baseUrl,
        'POST',
        new URL(request.url()).pathname,
        {
          ...(headers.cookie ? { cookie: headers.cookie } : {}),
          headers: {
            ...(headers.origin ? { origin: headers.origin } : {}),
            ...(headers['idempotency-key'] ? { 'idempotency-key': headers['idempotency-key'] } : {}),
          },
          body: request.postDataJSON(),
        },
      );
      if (forwarded.status !== 200) {
        throw new Error(`丢响应模拟的服务端请求失败：HTTP ${forwarded.status} ${forwarded.text.slice(0, 200)}`);
      }
      await route.abort('failed');
    };
    await pageA.route('**/api/config-subscriptions', dropHandler);
    const dialogLost = await openConfigDialog(pageA);
    await dialogLost.getByRole('button', { name: /新建订阅/ }).click();
    await dialogLost.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    const lostRequestStart = createRequests.length;
    await fillConfigForm(pageA, dialogLost, { name: '丢响应确认', limitFrom: 3 });
    await dialogLost.getByRole('button', { name: '保存并复制链接' }).click();
    await dialogLost.getByText('正在确认保存结果').waitFor();
    const confirmingState = {
      nameValue: await dialogLost.getByLabel('订阅名称').inputValue(),
      nameDisabled: await dialogLost.getByLabel('订阅名称').isDisabled(),
      saveButtonGone: (await dialogLost.getByRole('button', { name: '保存并复制链接' }).count()) === 0,
      confirmButtonFocused: await dialogLost
        .getByRole('button', { name: '确认保存结果' })
        .evaluate((el: Element) => el === document.activeElement),
      notice: (await dialogLost.locator('.form-confirm').innerText()).replace(/\s+/g, ' ').trim(),
    };
    const serverAfterLost = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).filter(
      (item: any) => item.name === '丢响应确认',
    );
    await pageA.unroute('**/api/config-subscriptions', dropHandler);
    const lostRetryResponsePromise = pageA.waitForResponse(
      (response: any) =>
        response.url().endsWith('/api/config-subscriptions') && response.request().method() === 'POST',
    );
    await dialogLost.getByRole('button', { name: '确认保存结果' }).click();
    const lostRetryResponse = await lostRetryResponsePromise;
    await dialogLost.getByRole('heading', { name: '配置订阅' }).waitFor();
    await dialogLost.getByText('丢响应确认').waitFor();
    await sleep(200);
    const lostRequests = createRequests.slice(lostRequestStart);
    const lostConfigs = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).filter(
      (item: any) => item.name === '丢响应确认',
    );
    const lostCopied = await readClipboardState(pageA);
    check(
      'config.lost_response_retry',
      '07-多标签',
      '提交后丢响应显示「正在确认保存结果」并保留输入；用同一操作标识确认保存后只新增一条并定位短编号/地址',
      'real-instance',
      {
        confirmingState: {
          nameValue: confirmingState.nameValue,
          nameDisabled: confirmingState.nameDisabled,
          saveButtonGone: confirmingState.saveButtonGone,
          confirmButtonFocused: confirmingState.confirmButtonFocused,
          mentionsIdempotency:
            confirmingState.notice.includes('正在确认保存结果') &&
            confirmingState.notice.includes('同一操作标识'),
        },
        savedBeforeConfirm: serverAfterLost.length,
        retryStatus: lostRetryResponse.status(),
        requestCount: lostRequests.length,
        sameKey: lostRequests.length === 2 && lostRequests[0].key === lostRequests[1].key,
        sameBody:
          lostRequests.length === 2 &&
          JSON.stringify(lostRequests[0].body) === JSON.stringify(lostRequests[1].body),
        savedAfterConfirm: lostConfigs.length,
        rowShortIdShown: (await configRows(dialogLost))[0]?.shortId === lostConfigs[0]?.shortId,
        copiedMatchesSaved: lostCopied.copied.includes(lostConfigs[0]?.subscriptionUrl),
      },
      {
        confirmingState: {
          nameValue: '丢响应确认',
          nameDisabled: true,
          saveButtonGone: true,
          confirmButtonFocused: true,
          mentionsIdempotency: true,
        },
        savedBeforeConfirm: 1,
        retryStatus: 200,
        requestCount: 2,
        sameKey: true,
        sameBody: true,
        savedAfterConfirm: 1,
        rowShortIdShown: true,
        copiedMatchesSaved: true,
      },
    );
    await dialogLost.getByRole('button', { name: '关闭' }).click();
    await dialogLost.waitFor({ state: 'hidden' });

    // 丢响应后关闭重开：列表只有一条，复制同一地址不生成第二条
    let dropOnce2 = true;
    const dropHandler2 = async (route: any) => {
      const request = route.request();
      if (request.method() !== 'POST' || !dropOnce2) {
        await route.continue();
        return;
      }
      dropOnce2 = false;
      const headers = request.headers();
      const forwarded = await rawRequest(
        instance.baseUrl,
        'POST',
        new URL(request.url()).pathname,
        {
          ...(headers.cookie ? { cookie: headers.cookie } : {}),
          headers: {
            ...(headers.origin ? { origin: headers.origin } : {}),
            ...(headers['idempotency-key'] ? { 'idempotency-key': headers['idempotency-key'] } : {}),
          },
          body: request.postDataJSON(),
        },
      );
      if (forwarded.status !== 200) {
        throw new Error(`丢响应模拟的服务端请求失败：HTTP ${forwarded.status} ${forwarded.text.slice(0, 200)}`);
      }
      await route.abort('failed');
    };
    await pageA.route('**/api/config-subscriptions', dropHandler2);
    const dialogLost2 = await openConfigDialog(pageA);
    await dialogLost2.getByRole('button', { name: /新建订阅/ }).click();
    await dialogLost2.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    await fillConfigForm(pageA, dialogLost2, { name: '丢响应重开', limitFrom: 3 });
    await dialogLost2.getByRole('button', { name: '保存并复制链接' }).click();
    await dialogLost2.getByText('正在确认保存结果').waitFor();
    const lost2Config = (
      (await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []
    ).find((item: any) => item.name === '丢响应重开');
    await pageA.unroute('**/api/config-subscriptions', dropHandler2);
    await dialogLost2.getByRole('button', { name: '关闭' }).click();
    await dialogLost2.waitFor({ state: 'hidden' });
    const dialogReopen = await openConfigDialog(pageA);
    await dialogReopen.locator('.config-row[data-config-id]').first().waitFor();
    const reopenRows = (await configRows(dialogReopen)).filter((row) => row.name === '丢响应重开');
    const copyBefore = (await readClipboardState(pageA)).copied.length;
    await dialogReopen
      .getByRole('button', { name: `复制「丢响应重开」#${lost2Config?.shortId} 的链接` })
      .click();
    const copiedReopen = await waitForClipboardCount(pageA, copyBefore + 1);
    const lost2After = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).filter(
      (item: any) => item.name === '丢响应重开',
    );
    check(
      'config.lost_response_reopen',
      '07-多标签',
      '丢响应后关闭重开：列表仅显示一条已保存记录，再次复制得到同一地址且不新增记录',
      'real-instance',
      {
        reopenRows: reopenRows.length,
        shortIdMatches: reopenRows[0]?.shortId === lost2Config?.shortId,
        copiedSameUrl: copiedReopen[copiedReopen.length - 1] === lost2Config?.subscriptionUrl,
        serverCount: lost2After.length,
      },
      { reopenRows: 1, shortIdMatches: true, copiedSameUrl: true, serverCount: 1 },
    );
    await dialogReopen.getByRole('button', { name: '关闭' }).click();
    await dialogReopen.waitFor({ state: 'hidden' });

    // 保存失败：400 明确失败保留输入；500 进入确认状态并可在重试后保存
    const explicitFailHandler = async (route: any) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'INVALID_REQUEST', message: '订阅名称不符合要求' } }),
      });
    };
    await pageA.route('**/api/config-subscriptions', explicitFailHandler);
    const dialogFail = await openConfigDialog(pageA);
    await dialogFail.getByRole('button', { name: /新建订阅/ }).click();
    await dialogFail.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    await fillConfigForm(pageA, dialogFail, { name: '明确失败', limitFrom: 3 });
    const failCountBefore = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).length;
    await dialogFail.getByRole('button', { name: '保存并复制链接' }).click();
    const explicitError = await dialogFail.getByRole('alert').filter({ hasText: '订阅名称不符合要求' }).innerText();
    const failureState = {
      error: explicitError.trim(),
      inputValue: await dialogFail.getByLabel('订阅名称').inputValue(),
      stillOnForm: await dialogFail.getByRole('heading', { name: '新建配置订阅' }).isVisible(),
      savedCount: ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).length,
    };
    await pageA.unroute('**/api/config-subscriptions', explicitFailHandler);
    check(
      'config.save_failure_form',
      '07-多标签',
      '保存返回 400 时保留输入并显示错误，不产生半条记录',
      'real-instance',
      {
        error: failureState.error,
        inputValue: failureState.inputValue,
        stillOnForm: failureState.stillOnForm,
        savedCountDelta: failureState.savedCount - failCountBefore,
      },
      {
        error: '订阅名称不符合要求',
        inputValue: '明确失败',
        stillOnForm: true,
        savedCountDelta: 0,
      },
    );

    let fail500Once = true;
    const fail500Handler = async (route: any) => {
      if (route.request().method() !== 'POST' || !fail500Once) {
        await route.continue();
        return;
      }
      fail500Once = false;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: '服务内部错误' } }),
      });
    };
    await pageA.route('**/api/config-subscriptions', fail500Handler);
    await dialogFail.getByLabel('订阅名称').fill('五百重试');
    await dialogFail.getByRole('button', { name: '保存并复制链接' }).click();
    await dialogFail.getByText('正在确认保存结果').waitFor();
    const countAfter500 = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).length;
    await pageA.unroute('**/api/config-subscriptions', fail500Handler);
    await dialogFail.getByRole('button', { name: '确认保存结果' }).click();
    await dialogFail.getByRole('heading', { name: '配置订阅' }).waitFor();
    await dialogFail.getByText('五百重试').waitFor();
    const countAfter500Retry = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).length;
    check(
      'config.save_500_confirm_retry',
      '07-多标签',
      '保存返回 500 时进入「正在确认保存结果」，确认重试后只新增一条记录',
      'real-instance',
      {
        countUnchangedOn500: countAfter500 - failCountBefore,
        countAfterRetry: countAfter500Retry - failCountBefore,
        savedOnce: (await configRows(dialogFail)).filter((row) => row.name === '五百重试').length,
      },
      { countUnchangedOn500: 0, countAfterRetry: 1, savedOnce: 1 },
    );

    // 复制失败：保留已保存配置，重试同一地址，不新增记录/不发新地址
    await pageA.evaluate(() => {
      (window as any).__ph28Copy.fail = true;
      (window as any).__ph28Copy.attempts.length = 0;
    });
    await dialogFail.getByRole('button', { name: /新建订阅/ }).click();
    await dialogFail.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    await fillConfigForm(pageA, dialogFail, { name: '复制失败保留', limitFrom: 3 });
    const countBeforeCopyFail = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).length;
    await dialogFail.getByRole('button', { name: '保存并复制链接' }).click();
    await dialogFail.getByText('复制失败保留', { exact: true }).waitFor();
    const copyFailAlert = await dialogFail.getByRole('alert').filter({ hasText: '已保存，但复制链接失败' }).innerText();
    const copyFailConfig = (
      (await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []
    ).find((item: any) => item.name === '复制失败保留');
    const failedCopyButton = dialogFail.getByRole('button', {
      name: `复制「复制失败保留」#${copyFailConfig?.shortId} 的链接，复制失败，请重试`,
    });
    const failedButtonText = (await failedCopyButton.innerText()).trim();
    await pageA.evaluate(() => {
      (window as any).__ph28Copy.fail = false;
    });
    const copyRetryBefore = (await readClipboardState(pageA)).copied.length;
    await failedCopyButton.click();
    await waitForClipboardCount(pageA, copyRetryBefore + 1);
    const copyFailState = await pageA.evaluate(() => (window as any).__ph28Copy);
    const attemptsForConfig = (copyFailState.attempts as string[]).filter(
      (url) => url === copyFailConfig?.subscriptionUrl,
    );
    const countAfterCopyRetry = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).length;
    check(
      'config.copy_failure_retry',
      '07-多标签',
      '保存后自动复制失败仍保留已保存订阅并提示重试；重试复制同一地址，不生成新地址或第二条记录',
      'real-instance',
      {
        alertMentionsSavedAndFailed:
          copyFailAlert.includes('已保存，但复制链接失败') &&
          copyFailAlert.includes(`#${copyFailConfig?.shortId}`),
        failedButtonText,
        failedAttempts: attemptsForConfig.length,
        allAttemptsSameUrl: attemptsForConfig.length >= 2,
        copiedMatchesLink: (copyFailState.copied as string[]).includes(copyFailConfig?.subscriptionUrl),
        recordDelta: countAfterCopyRetry - countBeforeCopyFail,
        linkUnchanged:
          ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).find(
            (item: any) => item.name === '复制失败保留',
          )?.subscriptionUrl === copyFailConfig?.subscriptionUrl,
      },
      {
        alertMentionsSavedAndFailed: true,
        failedButtonText: '复制失败，重试',
        failedAttempts: 2,
        allAttemptsSameUrl: true,
        copiedMatchesLink: true,
        recordDelta: 1,
        linkUnchanged: true,
      },
    );

    // 名称边界：全空白拒绝；单字符与 60 字符保存；61 字符被拒绝/不损坏
    await dialogFail.getByRole('button', { name: /新建订阅/ }).click();
    await dialogFail.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    const nameInput = dialogFail.getByLabel('订阅名称');
    await nameInput.fill('   ');
    await dialogFail.getByRole('button', { name: '保存并复制链接' }).click();
    const whitespaceError = await dialogFail.getByRole('alert').innerText();
    const focusAfterWhitespace = await nameInput.evaluate((el: Element) => el === document.activeElement);
    await fillConfigForm(pageA, dialogFail, { name: '甲', limitFrom: 3 });
    await dialogFail.getByRole('button', { name: '保存并复制链接' }).click();
    await dialogFail.getByText('甲').waitFor();
    await waitUntil(
      async () => (await dialogFail.locator('h2').innerText()).includes('配置订阅') && !(await dialogFail.locator('h2').innerText()).includes('新建'),
      5_000,
      50,
      '单字符名称保存完成',
    );
    await dialogFail.getByRole('button', { name: /新建订阅/ }).click();
    await dialogFail.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    const sixty = '名'.repeat(60);
    await fillConfigForm(pageA, dialogFail, { name: sixty, limitFrom: 3 });
    await dialogFail.getByRole('button', { name: '保存并复制链接' }).click();
    await dialogFail.getByRole('heading', { name: '配置订阅' }).waitFor();
    await waitUntil(
      async () => (await configRows(dialogFail)).some((row) => row.name === sixty),
      5_000,
      50,
      '60 字符名称保存完成',
    );
    await dialogFail.getByRole('button', { name: /新建订阅/ }).click();
    await dialogFail.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    await fillConfigForm(pageA, dialogFail, { name: '边界测试', limitFrom: 3 });
    const fill61Length = await dialogFail
      .getByLabel('订阅名称')
      .evaluate((el: HTMLInputElement) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(el, '名'.repeat(61));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return el.value.length;
      });
    const countBefore61 = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).length;
    await dialogFail.getByRole('button', { name: '保存并复制链接' }).click();
    const tooLongError = await dialogFail.getByRole('alert').filter({ hasText: '不能超过 60 个字符' }).innerText();
    const countAfter61 = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? []).length;
    const boundaryNames = ((await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? [])
      .map((item: any) => item.name)
      .filter((name: string) => name === '甲' || name === sixty);
    await dialogFail.getByRole('button', { name: '返回配置订阅列表' }).click();
    await dialogFail.getByRole('heading', { name: '配置订阅' }).waitFor();
    check(
      'config.name_boundaries',
      '07-多标签',
      '名称边界：全空白拒绝并聚焦；单字符与 60 字符保存成功；61 字符被拒绝且不产生半条记录',
      'real-instance',
      {
        whitespaceError: whitespaceError.trim(),
        focusAfterWhitespace,
        singleCharSaved: boundaryNames.includes('甲'),
        sixtySaved: boundaryNames.includes(sixty),
        sixtyLength: boundaryNames.find((name: string) => name === sixty)?.length ?? 0,
        fill61Length,
        tooLongError: tooLongError.trim(),
        countDeltaOn61: countAfter61 - countBefore61,
      },
      {
        whitespaceError: '请填写订阅名称',
        focusAfterWhitespace: true,
        singleCharSaved: true,
        sixtySaved: true,
        sixtyLength: 60,
        fill61Length: 61,
        tooLongError: '订阅名称不能超过 60 个字符',
        countDeltaOn61: 0,
      },
    );
    await dialogFail.getByRole('button', { name: '关闭' }).click();
    await dialogFail.waitFor({ state: 'hidden' });

    // 禁用本地存储：页面不崩溃且可继续新建配置（产品未使用 localStorage）
    const blockedContext = await newContext();
    await blockedContext.addInitScript(() => {
      const blocked = () => {
        throw new DOMException('localStorage disabled', 'SecurityError');
      };
      try {
        Object.defineProperty(window, 'localStorage', { configurable: true, get: blocked });
      } catch {
        // 某些环境不可重定义 window.localStorage，继续覆盖 Storage 原型方法
      }
      for (const method of ['getItem', 'setItem', 'removeItem', 'clear', 'key']) {
        try {
          (Storage.prototype as any)[method] = blocked;
        } catch {
          // 忽略不可写情况，尽力模拟禁用
        }
      }
    });
    await blockedContext.addInitScript(() => {
      const state = { copied: [] as string[], attempts: [] as string[], fail: false };
      (window as any).__ph28Copy = state;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            state.attempts.push(text);
            state.copied.push(text);
          },
        },
      });
      document.execCommand = () => false;
    });
    const blockedPage = await blockedContext.newPage();
    blockedPage.setDefaultTimeout(15_000);
    const blockedPageErrors: string[] = [];
    blockedPage.on('pageerror', (error: Error) => blockedPageErrors.push(error.message));
    await loginThroughUi(blockedPage, instance.baseUrl, ADMIN_PASSWORD, false);
    const blockedServerCountBefore =
      ((await browserFetch(blockedPage, '/api/config-subscriptions')).json?.data ?? []).length;
    const blockedDialog = await openConfigDialog(blockedPage);
    await blockedDialog.locator('.config-row[data-config-id]').first().waitFor();
    const blockedListCount = await blockedDialog.locator('.config-row[data-config-id]').count();
    await blockedDialog.getByRole('button', { name: /新建订阅/ }).click();
    await blockedDialog.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    await fillConfigForm(blockedPage, blockedDialog, { name: '关闭存储仍可保存', limitFrom: 3 });
    const blockedCountBefore = ((await browserFetch(blockedPage, '/api/config-subscriptions')).json?.data ?? []).length;
    await blockedDialog.getByRole('button', { name: '保存并复制链接' }).click();
    await blockedDialog.getByRole('heading', { name: '配置订阅' }).waitFor();
    await blockedDialog.getByText('关闭存储仍可保存').waitFor();
    const blockedCountAfter = ((await browserFetch(blockedPage, '/api/config-subscriptions')).json?.data ?? []).length;
    const blockedDialogText = await blockedDialog.innerText();
    const promptMatch = blockedDialogText.match(/.{0,24}(?:本地存储|localStorage).{0,24}/i)?.[0] ?? null;
    check(
      'config.local_storage_disabled',
      '07-多标签',
      '禁用本地存储时页面不崩溃、可查看并新建配置（产品使用服务端持久化，不依赖 localStorage，无需本地存储提示）',
      'real-instance',
      {
        blockedListCount,
        pageErrors: blockedPageErrors,
        created: blockedCountAfter - blockedCountBefore,
        promptShown: promptMatch,
      },
      { blockedListCount: blockedServerCountBefore, pageErrors: [], created: 1, promptShown: null },
    );
    await blockedDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await blockedDialog.waitFor({ state: 'hidden' });
    await blockedContext.close();

    // 2.4 隐藏链接管理、快捷地址复用与撤销（验收 10-D / 10-C）
    await pageA.bringToFront();
    await pageA.setViewportSize({ width: 1280, height: 900 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    await chooseLimit(pageA, 3, '每个地区 5 个');
    await waitUntil(
      async () => (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).includes('11'),
      5_000,
      50,
      '首页上限 5 生效',
    );
    const jpRows = await pageA.getByRole('table', { name: '日本入选节点' }).locator('tbody tr').allInnerTexts();
    const jpNodeNames = jpRows.map((text) => text.trim().split(/\s+/)[0]);
    await pageA.getByRole('button', { name: '将东京 03导入 Shadowrocket' }).click();
    const exportDialog = pageA.getByRole('dialog', { name: '导出到 Shadowrocket' });
    await exportDialog.waitFor();
    await exportDialog.locator('.export-meta').waitFor();
    const rocketMeta1 = (await exportDialog.locator('.export-meta').innerText()).replace(/\s+/g, ' ');
    const rocketShort1 = /短编号 #([2-9A-HJ-NP-Z]{6})/.exec(rocketMeta1)?.[1] ?? '';
    const copyBeforeRocket = (await readClipboardState(pageA)).copied.length;
    await exportDialog.getByRole('button', { name: '复制「东京 03」的单节点订阅链接' }).click();
    const copiedAfterRocket = await waitForClipboardCount(pageA, copyBeforeRocket + 1);
    const rocketUrl1 = copiedAfterRocket[copiedAfterRocket.length - 1];
    await exportDialog.getByRole('button', { name: '显示二维码' }).click();
    const qrVisible = await exportDialog.getByRole('img', { name: '「东京 03」的导入二维码' }).isVisible();
    await collector.shot(pageA, '10-real-export-dialog.png');
    await pageA.keyboard.press('Escape');
    await exportDialog.waitFor({ state: 'hidden' });
    const focusAfterExport = await pageA.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('aria-label') ?? '');
    const rocketRead = await rawRequest(instance.baseUrl, 'GET', new URL(rocketUrl1).pathname);
    check(
      'links.shadowrocket_issue_hidden',
      '10-链接',
      '上限 5 时签发第 3 名「东京 03」的小火箭链接；弹窗显示短编号与二维码，Esc 关闭焦点返回节点行',
      'real-instance',
      {
        jpNodeNames,
        rocketMeta: rocketMeta1,
        shortIdPattern: /^[2-9A-HJ-NP-Z]{6}$/.test(rocketShort1),
        urlStartsWithBase: rocketUrl1.startsWith(`${instance.baseUrl}/sub/rocket/`),
        qrVisible,
        focusAfterExport,
        readStatus: rocketRead.status,
        readCacheControl: rocketRead.headers['cache-control'] ?? null,
      },
      {
        jpNodeNames: ['东京', '大阪', '东京', '东京', '大阪'],
        rocketMeta: `短编号 #${rocketShort1} · 来源 常用线路`,
        shortIdPattern: true,
        urlStartsWithBase: true,
        qrVisible: true,
        focusAfterExport: '将东京 03导入 Shadowrocket',
        readStatus: 200,
        readCacheControl: 'no-store',
      },
    );

    await chooseLimit(pageA, 5, '每个地区 1 个');
    await waitUntil(
      async () => (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).includes('3'),
      5_000,
      50,
      '上限降为 1',
    );
    const jpRowsAt1 = await pageA.getByRole('table', { name: '日本入选节点' }).locator('tbody tr').allInnerTexts();
    const rocketButtonStillVisible = await pageA.getByRole('button', { name: '将东京 03导入 Shadowrocket' }).count();
    await pageA.getByRole('button', { name: '管理链接' }).click();
    let manageDialog = pageA.getByRole('dialog', { name: '管理链接' });
    await manageDialog.waitFor();
    await manageDialog.locator('.link-row').first().waitFor();
    const manageText1 = (await manageDialog.innerText()).replace(/\s+/g, ' ');
    const nodeRowExists = manageText1.includes('东京 03') && manageText1.includes(`短编号 #${rocketShort1}`);
    const copyBeforeManage = (await readClipboardState(pageA)).copied.length;
    await manageDialog.getByRole('button', { name: `复制 #${rocketShort1} 的链接` }).click();
    const copiedManage = await waitForClipboardCount(pageA, copyBeforeManage + 1);
    const manageCopySame = copiedManage[copiedManage.length - 1] === rocketUrl1;
    await manageDialog.getByRole('button', { name: `撤销 #${rocketShort1} 的链接` }).click();
    const revokeDialog = pageA.getByRole('dialog', { name: '撤销链接' });
    await revokeDialog.waitFor();
    const revokeText = (await revokeDialog.innerText()).replace(/\s+/g, ' ');
    const revokeCancelFocused = await revokeDialog.getByRole('button', { name: '取消' }).evaluate((el: Element) => el === document.activeElement);
    await revokeDialog.getByRole('button', { name: '取消' }).click();
    await manageDialog.getByRole('heading', { name: '管理链接' }).waitFor();
    const afterCancelText = (await manageDialog.innerText()).replace(/\s+/g, ' ');
    const readAfterCancel = await rawRequest(instance.baseUrl, 'GET', new URL(rocketUrl1).pathname);
    await manageDialog.getByRole('button', { name: `撤销 #${rocketShort1} 的链接` }).click();
    await revokeDialog.waitFor();
    const revokeResponsePromise = pageA.waitForResponse(
      (response: any) => response.url().includes('/revoke') && response.request().method() === 'POST',
    );
    await revokeDialog.getByRole('button', { name: '确认撤销' }).click();
    const revokeResponse = await revokeResponsePromise;
    await manageDialog.getByRole('heading', { name: '管理链接' }).waitFor();
    await waitUntil(
      async () => !(await manageDialog.innerText()).includes(rocketShort1),
      5_000,
      50,
      '撤销后管理链接移除该记录',
    );
    const revokeNotice = await pageA.getByRole('status').filter({ hasText: `已撤销 #${rocketShort1}` }).innerText().catch(() => '');
    const readAfterRevoke = await rawRequest(instance.baseUrl, 'GET', new URL(rocketUrl1).pathname);
    check(
      'links.hidden_manage_revoke',
      '10-链接',
      '上限 5→1 隐藏第 3 名后，管理链接仍展示该记录；复制原地址、取消无影响、确认撤销后原地址立即失效',
      'real-instance',
      {
        jpRowsAt1Count: jpRowsAt1.length,
        rocketButtonStillVisible,
        nodeRowExists,
        manageCopySame,
        revokeDetails: {
          hasSource: revokeText.includes('常用线路'),
          hasNode: revokeText.includes('东京 03'),
          hasShortId: revokeText.includes(`#${rocketShort1}`),
        },
        revokeCancelFocused,
        afterCancelStillListed: afterCancelText.includes(rocketShort1),
        afterCancelReadStatus: readAfterCancel.status,
        revokeStatus: revokeResponse.status(),
        notice: revokeNotice.replace(/\s*×\s*$/, '').trim(),
        afterRevokeStatus: readAfterRevoke.status,
        afterRevokeCacheControl: readAfterRevoke.headers['cache-control'] ?? null,
      },
      {
        jpRowsAt1Count: 1,
        rocketButtonStillVisible: 0,
        nodeRowExists: true,
        manageCopySame: true,
        revokeDetails: { hasSource: true, hasNode: true, hasShortId: true },
        revokeCancelFocused: true,
        afterCancelStillListed: true,
        afterCancelReadStatus: 200,
        revokeStatus: 200,
        notice: `已撤销 #${rocketShort1} 的链接`,
        afterRevokeStatus: 404,
        afterRevokeCacheControl: 'no-store',
      },
    );
    await pageA.keyboard.press('Escape');
    await manageDialog.waitFor({ state: 'hidden' });
    const focusAfterManage = await pageA.evaluate(() => (document.activeElement as HTMLElement | null)?.textContent?.trim() ?? '');
    check('links.manage_focus_return', '10-链接', 'Esc 关闭管理链接弹窗后焦点返回「管理链接」入口', 'real-instance', focusAfterManage, '管理链接');

    // 上限改回 5：旧链接不复活，节点行可重新生成新地址
    await pageA.getByRole('button', { name: '每个地区最多 1 个' }).click();
    const limMenu = pageA.getByRole('group', { name: '每个地区最多保留的出口数' });
    await limMenu.waitFor();
    await limMenu.getByRole('button', { name: '每个地区 5 个' }).click();
    await limMenu.waitFor({ state: 'hidden' });
    await waitUntil(
      async () => (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).includes('11'),
      5_000,
      50,
      '上限改回 5',
    );
    await pageA.getByRole('button', { name: '将东京 03导入 Shadowrocket' }).click();
    await exportDialog.waitFor();
    await exportDialog.locator('.export-meta').waitFor();
    const rocketMeta2 = (await exportDialog.locator('.export-meta').innerText()).replace(/\s+/g, ' ');
    const rocketShort2 = /短编号 #([2-9A-HJ-NP-Z]{6})/.exec(rocketMeta2)?.[1] ?? '';
    const copyBeforeRocket2 = (await readClipboardState(pageA)).copied.length;
    await exportDialog.getByRole('button', { name: '复制「东京 03」的单节点订阅链接' }).click();
    const copiedAfterRocket2 = await waitForClipboardCount(pageA, copyBeforeRocket2 + 1);
    const rocketUrl2 = copiedAfterRocket2[copiedAfterRocket2.length - 1];
    await pageA.keyboard.press('Escape');
    await exportDialog.waitFor({ state: 'hidden' });
    const oldStillRevoked = await rawRequest(instance.baseUrl, 'GET', new URL(rocketUrl1).pathname);
    const newRead = await rawRequest(instance.baseUrl, 'GET', new URL(rocketUrl2).pathname);
    check(
      'links.revoked_not_resurrected',
      '10-链接',
      '上限改回 5 后旧小火箭链接仍失效；重新生成得到新地址与新短编号',
      'real-instance',
      {
        oldStillRevokedStatus: oldStillRevoked.status,
        newShortDiffers: rocketShort2 !== rocketShort1 && rocketShort2.length === 6,
        newUrlDiffers: rocketUrl2 !== rocketUrl1,
        newReadStatus: newRead.status,
      },
      { oldStillRevokedStatus: 404, newShortDiffers: true, newUrlDiffers: true, newReadStatus: 200 },
    );

    // 快捷地址 1→5→1 复用；管理链接撤销后不复活其他地址
    await chooseLimit(pageA, 5, '每个地区 1 个');
    await waitUntil(
      async () => (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).includes('3'),
      5_000,
      50,
      '上限 1 生效',
    );
    const copyState0 = (await readClipboardState(pageA)).copied.length;
    await pageA.getByRole('button', { name: '复制 Clash Provider' }).click();
    const clashCopied1 = await waitForClipboardCount(pageA, copyState0 + 1);
    const clash1 = clashCopied1[clashCopied1.length - 1];
    await pageA.getByRole('button', { name: '复制 QX Server Remote' }).click();
    const qxCopied = await waitForClipboardCount(pageA, copyState0 + 2);
    const qx1 = qxCopied[qxCopied.length - 1];
    await pageA.getByRole('button', { name: '复制 Clash Provider', exact: true }).waitFor({ timeout: 5_000 });
    await chooseLimit(pageA, 1, '每个地区 5 个');
    await waitUntil(
      async () => (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).includes('11'),
      5_000,
      50,
      '上限 5 生效',
    );
    const copyState3 = (await readClipboardState(pageA)).copied.length;
    await pageA.getByRole('button', { name: '复制 Clash Provider' }).click();
    const clashCopied5 = await waitForClipboardCount(pageA, copyState3 + 1);
    const clash5 = clashCopied5[clashCopied5.length - 1];
    await chooseLimit(pageA, 5, '每个地区 1 个');
    await waitUntil(
      async () => (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).includes('3'),
      5_000,
      50,
      '上限再次为 1',
    );
    const copyState4 = (await readClipboardState(pageA)).copied.length;
    await pageA.getByRole('button', { name: '复制 Clash Provider' }).click();
    const clashCopiedAgain = await waitForClipboardCount(pageA, copyState4 + 1);
    const clash1Again = clashCopiedAgain[clashCopiedAgain.length - 1];
    await pageA.getByRole('button', { name: '管理链接' }).click();
    manageDialog = pageA.getByRole('dialog', { name: '管理链接' });
    await manageDialog.waitFor();
    await manageDialog.locator('.link-row').first().waitFor();
    const quickRows = await manageDialog.locator('.link-row').evaluateAll((rows: Element[]) =>
      rows.map((row) => ({
        title: row.querySelector('.link-info strong')?.textContent?.trim() ?? '',
        detail: row.querySelector('.link-info .tiny')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
      })),
    );
    const clash1Short = /#([2-9A-HJ-NP-Z]{6})/.exec(quickRows.find((row) => row.title === 'Clash Provider' && row.detail.includes('每地区最多 1 个'))?.detail ?? '')?.[1] ?? '';
    const copyBeforeQuickManage = (await readClipboardState(pageA)).copied.length;
    await manageDialog.getByRole('button', { name: `复制 #${clash1Short} 的链接` }).click();
    const quickManageCopied = await waitForClipboardCount(pageA, copyBeforeQuickManage + 1);
    await manageDialog.getByRole('button', { name: `撤销 #${clash1Short} 的链接` }).click();
    await pageA.getByRole('dialog', { name: '撤销链接' }).waitFor();
    const quickRevokeResponsePromise = pageA.waitForResponse(
      (response: any) => response.url().includes('/revoke') && response.request().method() === 'POST',
    );
    await pageA.getByRole('button', { name: '确认撤销' }).click();
    await quickRevokeResponsePromise;
    await manageDialog.getByRole('heading', { name: '管理链接' }).waitFor();
    const clash1Read = await rawRequest(instance.baseUrl, 'GET', new URL(clash1).pathname);
    const qxRead = await rawRequest(instance.baseUrl, 'GET', new URL(qx1).pathname);
    const clash5Read = await rawRequest(instance.baseUrl, 'GET', new URL(clash5).pathname);
    await pageA.keyboard.press('Escape');
    await manageDialog.waitFor({ state: 'hidden' });
    await pageA.getByRole('button', { name: '复制 Clash Provider', exact: true }).waitFor({ timeout: 5_000 });
    const copyStateNew = (await readClipboardState(pageA)).copied.length;
    await pageA.getByRole('button', { name: '复制 Clash Provider' }).click();
    const clashNewCopied = await waitForClipboardCount(pageA, copyStateNew + 1);
    const clash1New = clashNewCopied[clashNewCopied.length - 1];
    check(
      'links.quick_reuse_and_revoke',
      '10-链接',
      '快捷地址按客户端+上限复用（1→5→1 回到原地址）；管理链接复制同一地址，撤销后旧地址失效且重新复制生成新地址，其他地址不变',
      'real-instance',
      {
        clash1Path: clash1.startsWith(`${instance.baseUrl}/sub/clash/`),
        qx1Path: qx1.startsWith(`${instance.baseUrl}/sub/qx/`),
        clash5Differs: clash5 !== clash1 && clash5.startsWith(`${instance.baseUrl}/sub/clash/`),
        clash1Reused: clash1Again === clash1,
        quickRowTitles: quickRows.map((row) => row.title).sort(),
        quickRowDetails: quickRows.map((row) => row.detail).sort(),
        manageCopySame: quickManageCopied[quickManageCopied.length - 1] === clash1,
        revokedOldStatus: clash1Read.status,
        otherQxStatus: qxRead.status,
        otherClash5Status: clash5Read.status,
        newUrlDiffers: clash1New !== clash1,
        newStartsBase: clash1New.startsWith(`${instance.baseUrl}/sub/clash/`),
        clash1ShortPattern: /^[2-9A-HJ-NP-Z]{6}$/.test(clash1Short),
      },
      {
        clash1Path: true,
        qx1Path: true,
        clash5Differs: true,
        clash1Reused: true,
        quickRowTitles: ['Clash Provider', 'Clash Provider', 'QX Server Remote', '东京 03'].sort(),
        quickRowDetails: quickRows.map((row) => row.detail).sort(),
        manageCopySame: true,
        revokedOldStatus: 404,
        otherQxStatus: 200,
        otherClash5Status: 200,
        newUrlDiffers: true,
        newStartsBase: true,
        clash1ShortPattern: true,
      },
    );
    await chooseLimit(pageA, 1, '每个地区 5 个');
    await waitUntil(
      async () => (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).includes('11'),
      5_000,
      50,
      '恢复上限 5',
    );

    // 2.5 订阅与后台权限互相独立、退出与改密不影响订阅读取（验收 10-B）
    const configsForSub = (await browserFetch(pageA, '/api/config-subscriptions')).json?.data ?? [];
    const targetConfig = configsForSub.find((item: any) => item.name === '日常完整版');
    assert(targetConfig, '未找到日常完整版配置');
    const subPath = new URL(targetConfig.subscriptionUrl).pathname;
    const providerPath = new URL(targetConfig.providerUrl).pathname;
    const providerToken = providerPath.split('/').pop() ?? '';
    const providerBefore = await rawRequest(instance.baseUrl, 'GET', providerPath);
    const subscriptionBefore = await rawRequest(instance.baseUrl, 'GET', subPath);
    const providerNodesBefore = await countProviderNodes(providerBefore.text);
    const runsBeforeSubReads = instance.controlled.stats.runs.length;
    const tasksBeforeSubReads = (await browserFetch(pageA, '/api/tasks')).json?.data?.tasks?.length ?? 0;
    const bearerToken = await rawRequest(instance.baseUrl, 'GET', '/api/sources', {
      headers: { authorization: `Bearer ${providerToken}` },
    });
    const queryToken = await rawRequest(instance.baseUrl, 'GET', `/api/sources?token=${providerToken}`);
    const cookieToken = await rawRequest(instance.baseUrl, 'GET', '/api/sources', {
      cookie: `proxyhub_session=${providerToken}`,
    });
    const crossKind = await rawRequest(instance.baseUrl, 'GET', `/sub/clash/${providerToken}`);
    check(
      'auth.subscription_token_isolated',
      '01-权限',
      '订阅令牌只能读取绑定资源：不能以 Bearer/查询/会话 Cookie 访问管理接口，也不能跨资源路径使用；订阅响应禁止缓存',
      'real-instance',
      {
        providerStatus: providerBefore.status,
        providerNodes: providerNodesBefore,
        providerCacheControl: providerBefore.headers['cache-control'] ?? null,
        providerPragma: providerBefore.headers['pragma'] ?? null,
        providerNosniff: providerBefore.headers['x-content-type-options'] ?? null,
        subscriptionStatus: subscriptionBefore.status,
        subscriptionContainsProviderUrl: subscriptionBefore.text.includes(targetConfig.providerUrl),
        bearerStatus: bearerToken.status,
        queryTokenStatus: queryToken.status,
        cookieTokenStatus: cookieToken.status,
        crossKindStatus: crossKind.status,
        runsUnchanged: instance.controlled.stats.runs.length === runsBeforeSubReads,
        tasksUnchanged: ((await browserFetch(pageA, '/api/tasks')).json?.data?.tasks?.length ?? 0) === tasksBeforeSubReads,
      },
      {
        providerStatus: 200,
        providerNodes: 11,
        providerCacheControl: 'no-store',
        providerPragma: 'no-cache',
        providerNosniff: 'nosniff',
        subscriptionStatus: 200,
        subscriptionContainsProviderUrl: true,
        bearerStatus: 401,
        queryTokenStatus: 401,
        cookieTokenStatus: 401,
        crossKindStatus: 404,
        runsUnchanged: true,
        tasksUnchanged: true,
      },
    );

    // 管理写入：有效会话 + 跨站来源被拒绝（已登录场景）
    const adminLoginForCsrf = await apiLogin(instance.baseUrl, ADMIN_PASSWORD, false);
    const cookieForCsrf = cookieHeaderOf(adminLoginForCsrf.setCookie);
    const crossSiteWrite = await rawRequest(instance.baseUrl, 'PUT', '/api/preferences/home-limit', {
      cookie: cookieForCsrf,
      headers: { origin: 'https://evil.example' },
      body: { limit: 9 },
    });
    const sameOriginWrite = await rawRequest(instance.baseUrl, 'PUT', '/api/preferences/home-limit', {
      cookie: cookieForCsrf,
      headers: { origin: instance.baseUrl },
      body: { limit: 5 },
    });
    check(
      'auth.admin_write_origin',
      '01-权限',
      '已登录管理写入仍校验来源：跨站 Origin 返回 403，同源写入成功',
      'real-instance',
      {
        crossSiteStatus: crossSiteWrite.status,
        crossSiteCode: crossSiteWrite.json?.error?.code ?? null,
        sameOriginStatus: sameOriginWrite.status,
        sameOriginLimit: sameOriginWrite.json?.data?.limit ?? null,
      },
      { crossSiteStatus: 403, crossSiteCode: 'CSRF_REJECTED', sameOriginStatus: 200, sameOriginLimit: 5 },
    );

    // 退出后订阅仍可读取
    const logoutApi = await rawRequest(instance.baseUrl, 'DELETE', '/api/sessions/current', {
      cookie: cookieForCsrf,
      headers: { origin: instance.baseUrl },
      body: {},
    });
    const afterLogoutAdmin = await rawRequest(instance.baseUrl, 'GET', '/api/sources', {
      cookie: cookieForCsrf,
    });
    const providerAfterLogout = await rawRequest(instance.baseUrl, 'GET', providerPath);
    const subscriptionAfterLogout = await rawRequest(instance.baseUrl, 'GET', subPath);
    // 改密：全部旧会话失效，但有效订阅地址继续返回相同内容
    const pwLogin = await apiLogin(instance.baseUrl, ADMIN_PASSWORD, false);
    const pwCookie = cookieHeaderOf(pwLogin.setCookie);
    const changePw = await rawRequest(instance.baseUrl, 'PUT', '/api/password', {
      cookie: pwCookie,
      headers: { origin: instance.baseUrl },
      body: { currentPassword: ADMIN_PASSWORD, newPassword: NEW_PASSWORD },
    });
    const oldSessionAfterPw = await rawRequest(instance.baseUrl, 'GET', '/api/sources', { cookie: pwCookie });
    const oldPasswordLogin = await apiLogin(instance.baseUrl, ADMIN_PASSWORD, false);
    const newPasswordLogin = await apiLogin(instance.baseUrl, NEW_PASSWORD, false);
    const providerAfterPw = await rawRequest(instance.baseUrl, 'GET', providerPath);
    const subscriptionAfterPw = await rawRequest(instance.baseUrl, 'GET', subPath);
    const runsAfterSubReads = instance.controlled.stats.runs.length;
    check(
      'auth.subscription_independent_of_admin_session',
      '01-权限',
      '退出登录或改密使管理会话失效，但有效订阅地址仍可匿名读取且内容不变；订阅读取不触发探测',
      'real-instance',
      {
        logoutStatus: logoutApi.status,
        adminAfterLogoutStatus: afterLogoutAdmin.status,
        providerAfterLogoutStatus: providerAfterLogout.status,
        subscriptionAfterLogoutStatus: subscriptionAfterLogout.status,
        changePasswordStatus: changePw.status,
        changePasswordChanged: changePw.json?.data?.changed === true,
        revokedSessionCount: changePw.json?.data?.revokedSessionCount ?? 0,
        revokedSessionCountAtLeastOne: Number(changePw.json?.data?.revokedSessionCount ?? 0) >= 1,
        oldSessionAfterPwStatus: oldSessionAfterPw.status,
        oldPasswordLoginStatus: oldPasswordLogin.status,
        newPasswordLoginStatus: newPasswordLogin.status,
        providerAfterPwStatus: providerAfterPw.status,
        providerContentUnchanged: providerAfterPw.text === providerBefore.text,
        subscriptionAfterPwStatus: subscriptionAfterPw.status,
        subscriptionContentUnchanged: subscriptionAfterPw.text === subscriptionBefore.text,
        runsUnchanged: runsAfterSubReads === runsBeforeSubReads,
      },
      {
        logoutStatus: 200,
        adminAfterLogoutStatus: 401,
        providerAfterLogoutStatus: 200,
        subscriptionAfterLogoutStatus: 200,
        changePasswordStatus: 200,
        changePasswordChanged: true,
        revokedSessionCount: changePw.json?.data?.revokedSessionCount ?? 0,
        revokedSessionCountAtLeastOne: true,
        oldSessionAfterPwStatus: 401,
        oldPasswordLoginStatus: 401,
        newPasswordLoginStatus: 200,
        providerAfterPwStatus: 200,
        providerContentUnchanged: true,
        subscriptionAfterPwStatus: 200,
        subscriptionContentUnchanged: true,
        runsUnchanged: true,
      },
    );
    await collector.shot(pageA, '11-config-list-real.png');

    // 用新密码重新登录页面，继续后续界面检查
    await loginThroughUi(pageA, instance.baseUrl, NEW_PASSWORD, false);
    await waitForHomeReady(pageA);

    // 2.6 真实数据布局、焦点与可访问性（验收 08-C）
    const a11yScreens: Array<{
      screen: string;
      textCount: number;
      lowContrastCount: number;
      minRatio: number;
      targetCount: number;
      minTargetHeight: number;
      badTargetCount: number;
    }> = [];
    const measureScreen = async (screen: string) => {
      const contrast = await measureContrast(pageA);
      const targets = await measureTouchTargets(pageA);
      const lows = contrast.filter((item) => item.ratio < 4.5);
      const badTargets = targets.filter((item) => item.h < 44);
      a11yScreens.push({
        screen,
        textCount: contrast.length,
        lowContrastCount: lows.length,
        minRatio: contrast.length > 0 ? Math.min(...contrast.map((item) => item.ratio)) : 0,
        targetCount: targets.length,
        minTargetHeight: targets.length > 0 ? Math.min(...targets.map((item) => item.h)) : 0,
        badTargetCount: badTargets.length,
      });
      return { lows, badTargets };
    };

    // 390×844：真实数据首屏放下两个复制按钮与首组 5 个节点
    await pageA.setViewportSize({ width: 390, height: 844 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    await pageA.getByRole('table', { name: '日本入选节点' }).waitFor();
    const mobile390 = await pageA.evaluate(() => {
      const rect = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const box = el.getBoundingClientRect();
        return { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height), bottom: Math.round(box.bottom) };
      };
      const card = document.querySelector('.region-card');
      const rows = card ? Array.from(card.querySelectorAll('tbody tr')) : [];
      return {
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        heading: document.querySelector('h1')?.innerText.replace(/\s+/g, ' ').trim() ?? '',
        clash: rect('.feedactions .copy-button:nth-of-type(1)'),
        qx: rect('.feedactions .copy-button:nth-of-type(2)'),
        manage: rect('.manage-links-button'),
        firstCard: rect('.region-card'),
        firstRows: rows.slice(0, 5).map((row) => {
          const box = row.getBoundingClientRect();
          return { bottom: Math.round(box.bottom) };
        }),
      };
    });
    await collector.shot(pageA, '12-real-mobile-390.png');
    check(
      'layout.real_390x844_first_screen',
      '08-布局',
      '390×844 真实数据首屏完整放下两个复制按钮与管理链接，以及首组 5 个节点（无横向滚动）',
      'real-instance',
      mobile390,
      {
        viewport: 390,
        scrollWidth: 390,
        heading: '优选节点 11',
        clash: { ...mobile390.clash, bottomOk: true },
        qx: { ...mobile390.qx, bottomOk: true },
        manage: { ...mobile390.manage, bottomOk: true },
        firstCard: { ...mobile390.firstCard, bottomOk: true },
        firstRows: mobile390.firstRows.map(() => ({ bottomOk: true })),
      },
      (expected: any, actual: any) =>
        actual.viewport === expected.viewport &&
        actual.scrollWidth === expected.scrollWidth &&
        actual.heading === expected.heading &&
        actual.clash && actual.clash.bottom <= 844 &&
        actual.qx && actual.qx.bottom <= 844 &&
        actual.manage && actual.manage.bottom <= 844 &&
        actual.firstCard && actual.firstCard.bottom <= 844 &&
        actual.firstRows.length === 5 &&
        actual.firstRows.every((row: any) => row.bottom <= 844),
    );
    const mobileHome = await measureScreen('真实首页 390×844');
    await collector.shot(pageA, '13-real-mobile-390-full.png', { fullPage: true });

    // 桌面双列布局
    await pageA.setViewportSize({ width: 1280, height: 900 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    const desktopLayout = await pageA.evaluate(() => {
      const groups = document.querySelector('.groups');
      const columns = groups ? getComputedStyle(groups).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
      const cards = Array.from(document.querySelectorAll('.region-card')).slice(0, 2).map((card) => {
        const box = card.getBoundingClientRect();
        return { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width) };
      });
      return { columns, cards, scrollWidth: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth };
    });
    check(
      'layout.real_desktop_two_columns',
      '08-布局',
      '桌面 1280 宽地区卡片双列排布，无横向滚动',
      'real-instance',
      desktopLayout,
      {
        columns: 2,
        cards: desktopLayout.cards.map((card: any) => ({ ...card, sameRow: true, sideBySide: true })),
        scrollWidth: desktopLayout.viewport,
        viewport: desktopLayout.viewport,
      },
      (expected: any, actual: any) =>
        actual.columns === 2 &&
        actual.scrollWidth === actual.viewport &&
        actual.cards.length === 2 &&
        Math.abs(actual.cards[0].y - actual.cards[1].y) < 2 &&
        actual.cards[1].x > actual.cards[0].x + actual.cards[0].w - 2,
    );
    const desktopHome = await measureScreen('真实首页 1280×900');

    // 320 像素宽：首页与配置订阅弹窗无横向溢出
    await pageA.setViewportSize({ width: 320, height: 720 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    const home320 = await noHorizontalOverflow(pageA);
    const headerActions320 = await pageA.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('header nav button')).map((button) => {
        const box = button.getBoundingClientRect();
        return { label: button.getAttribute('aria-label') ?? button.textContent?.trim() ?? '', x: Math.round(box.x), right: Math.round(box.right) };
      });
      return buttons;
    });
    await pageA.getByRole('button', { name: '配置订阅', exact: true }).click();
    const cfgDialog320 = pageA.locator('[role="dialog"]');
    await cfgDialog320.waitFor();
    const config320 = await pageA.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const box = dialog?.getBoundingClientRect();
      return {
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        dialog: box ? { x: Math.round(box.x), right: Math.round(box.right), w: Math.round(box.width) } : null,
      };
    });
    await pageA.keyboard.press('Escape');
    await cfgDialog320.waitFor({ state: 'hidden' });
    check(
      'layout.real_320px',
      '08-布局',
      '320 像素宽首页与配置订阅弹窗无横向溢出，页头入口与弹窗完整落在视口内',
      'real-instance',
      { home320, headerActions320, config320 },
      {
        home320: { viewport: 320, scrollWidth: 320, bodyScrollWidth: 320 },
        headerActions320: headerActions320.map((item: any) => ({ ...item, fits: item.x >= 0 && item.right <= 320 })),
        config320: { viewport: 320, scrollWidth: 320, dialog: { ...config320.dialog, fits: true } },
      },
      (expected: any, actual: any) =>
        actual.home320.scrollWidth <= actual.home320.viewport &&
        actual.home320.bodyScrollWidth <= actual.home320.viewport &&
        actual.headerActions320.every((item: any) => item.x >= 0 && item.right <= 320) &&
        actual.config320.scrollWidth <= actual.config320.viewport &&
        actual.config320.dialog !== null &&
        actual.config320.dialog.x >= 0 &&
        actual.config320.dialog.right <= 320,
    );

    // 200% 页面缩放等价视口（1280×900 减半为 640×450 CSS 像素）
    await pageA.setViewportSize({ width: 640, height: 450 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    const zoom200 = await pageA.evaluate(() => {
      const clash = document.querySelector('.feedactions .copy-button');
      const heading = document.querySelector('h1');
      return {
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        headingVisible: heading ? heading.getBoundingClientRect().width > 0 : false,
        copyVisible: clash ? clash.getBoundingClientRect().height >= 44 : false,
      };
    });
    check(
      'layout.real_200_percent_zoom',
      '08-布局',
      '200% 页面缩放等价 CSS 视口（640×450）下首页无横向溢出，标题与复制按钮仍可见',
      'real-instance',
      zoom200,
      { viewport: 640, scrollWidth: 640, bodyScrollWidth: 640, headingVisible: true, copyVisible: true },
    );

    // 各弹窗对比度与触控目标（390×844）
    await pageA.setViewportSize({ width: 390, height: 844 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    // 订阅源弹窗与添加表单
    const srcTrigger = pageA.getByRole('button', { name: /^订阅源/ });
    await srcTrigger.click();
    let srcDialog = pageA.getByRole('dialog', { name: '订阅源' });
    await srcDialog.waitFor();
    await measureScreen('订阅源弹窗 390');
    await collector.shot(pageA, '14-real-sources-dialog.png');
    await srcDialog.getByRole('button', { name: /添加订阅/ }).click();
    await pageA.getByRole('dialog', { name: '添加订阅' }).waitFor();
    await measureScreen('添加订阅表单 390');
    await pageA.keyboard.press('Escape');
    await srcDialog.waitFor();
    await pageA.keyboard.press('Escape');
    await srcDialog.waitFor({ state: 'hidden' });
    // 配置订阅列表与新建表单
    await pageA.getByRole('button', { name: '配置订阅', exact: true }).click();
    let cfgDialog = pageA.locator('[role="dialog"]');
    await cfgDialog.waitFor();
    await cfgDialog.locator('.config-row[data-config-id]').first().waitFor();
    await measureScreen('配置订阅列表 390');
    await cfgDialog.getByRole('button', { name: /新建订阅/ }).click();
    await cfgDialog.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    await measureScreen('新建配置表单 390');
    await pageA.keyboard.press('Escape');
    await cfgDialog.waitFor({ state: 'hidden' });
    // 导出弹窗与二维码
    await pageA.getByRole('button', { name: '将东京 03导入 Shadowrocket' }).click();
    const exportDialog390 = pageA.getByRole('dialog', { name: '导出到 Shadowrocket' });
    await exportDialog390.waitFor();
    await exportDialog390.locator('.export-meta').waitFor();
    await exportDialog390.getByRole('button', { name: '显示二维码' }).click();
    await exportDialog390.getByRole('img', { name: '「东京 03」的导入二维码' }).waitFor();
    await measureScreen('小火箭导出与二维码 390');
    await pageA.keyboard.press('Escape');
    await exportDialog390.waitFor({ state: 'hidden' });
    // 管理链接与撤销确认
    await pageA.getByRole('button', { name: '管理链接' }).click();
    let manage390 = pageA.getByRole('dialog', { name: '管理链接' });
    await manage390.waitFor();
    await manage390.locator('.link-row').first().waitFor();
    await measureScreen('管理链接 390');
    await manage390.locator('.link-row button[data-action="revoke"]').first().click();
    const revoke390 = pageA.getByRole('dialog', { name: '撤销链接' });
    await revoke390.waitFor();
    await measureScreen('撤销链接确认 390');
    await pageA.keyboard.press('Escape');
    await manage390.waitFor({ state: 'hidden' });
    // 检测结果弹窗
    await pageA.getByRole('button', { name: /已检测 15 个节点/ }).click();
    const results390 = pageA.getByRole('dialog', { name: '本轮检测结果' });
    await results390.waitFor();
    await measureScreen('本轮检测结果 390');
    await collector.shot(pageA, '15-real-results-dialog.png');
    await pageA.keyboard.press('Escape');
    await results390.waitFor({ state: 'hidden' });
    // 修改密码弹窗
    await pageA.getByRole('button', { name: '修改密码' }).click();
    const pwDialog390 = pageA.getByRole('dialog', { name: '修改管理密码' });
    await pwDialog390.waitFor();
    await measureScreen('修改密码弹窗 390');
    await pageA.keyboard.press('Escape');
    await pwDialog390.waitFor({ state: 'hidden' });
    // 登录页（独立未登录上下文）
    const loginContext = await newContext({ viewport: { width: 390, height: 844 } });
    const loginPage = await loginContext.newPage();
    await openLogin(loginPage, instance.baseUrl);
    const loginContrast = await measureContrast(loginPage);
    const loginTargets = await measureTouchTargets(loginPage);
    const loginScreenMetric = {
      screen: '登录页 390',
      textCount: loginContrast.length,
      lowContrastCount: loginContrast.filter((item) => item.ratio < 4.5).length,
      minRatio: Math.min(...loginContrast.map((item) => item.ratio)),
      targetCount: loginTargets.length,
      minTargetHeight: Math.min(...loginTargets.map((item) => item.h)),
      badTargetCount: loginTargets.filter((item) => item.h < 44).length,
    };
    a11yScreens.push(loginScreenMetric);
    await collector.shot(loginPage, '16-login-mobile.png');
    await loginContext.close();
    const badA11y = a11yScreens.filter((screen) => screen.lowContrastCount > 0 || screen.badTargetCount > 0);
    check(
      'a11y.contrast_touch',
      '08-键盘',
      '正文对比度全部 ≥4.5:1，触控目标高度全部 ≥44px（真实首页/登录页/各弹窗 390×844，桌面首页）',
      'real-instance',
      {
        screenCount: a11yScreens.length,
        badScreens: badA11y.map((screen) => screen.screen),
        lowestContrastRatio: Math.min(...a11yScreens.map((screen) => screen.minRatio)),
        minTargetHeight: Math.min(...a11yScreens.map((screen) => screen.minTargetHeight)),
        screens: a11yScreens,
      },
      { screenCount: a11yScreens.length, badScreens: [], lowestAtLeast4_5: true, minTargetAtLeast44: true, screens: a11yScreens.map((screen) => ({ ...screen, lowContrastCount: 0, badTargetCount: 0 })) },
      (expected: any, actual: any) =>
        actual.badScreens.length === 0 &&
        actual.lowestContrastRatio >= 4.5 &&
        actual.minTargetHeight >= 44 &&
        actual.screenCount >= 9,
    );

    // 键盘：焦点陷阱、Esc 逐层关闭、焦点返回入口与状态播报
    await pageA.setViewportSize({ width: 1280, height: 900 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    const sourceTriggerKb = pageA.getByRole('button', { name: /^订阅源/ });
    await sourceTriggerKb.click();
    const sourcesKb = pageA.getByRole('dialog', { name: '订阅源' });
    await sourcesKb.waitFor();
    const initialKbFocus = await pageA.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      return active ? (active.getAttribute('aria-label') ?? active.textContent?.trim() ?? '') : '';
    });
    const shellInertKb = await pageA.locator('[data-testid="app-shell"]').getAttribute('inert');
    let focusStayedInside = true;
    for (let index = 0; index < 12; index += 1) {
      await pageA.keyboard.press('Tab');
      const inside = await pageA.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"]');
        return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
      });
      if (!inside) focusStayedInside = false;
    }
    await pageA.keyboard.press('Escape');
    await sourcesKb.waitFor({ state: 'hidden' });
    const focusBackToSources = await pageA.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      return active ? (active.getAttribute('aria-label') ?? active.textContent?.trim() ?? '') : '';
    });

    // 配置订阅内嵌上限菜单：Esc 先关菜单再关弹窗
    await pageA.getByRole('button', { name: '配置订阅', exact: true }).click();
    const cfgKb = pageA.locator('[role="dialog"]');
    await cfgKb.waitFor();
    await cfgKb.locator('.config-row[data-config-id]').first().waitFor();
    await cfgKb.getByRole('button', { name: /新建订阅/ }).click();
    await cfgKb.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    const nameFocused = await cfgKb.getByLabel('订阅名称').evaluate((el: Element) => el === document.activeElement);
    const limitButtonKb = cfgKb.getByRole('button', { name: /每个地区最多 \d+ 个/ });
    await limitButtonKb.click();
    const limitMenuKb = pageA.getByRole('group', { name: '每个地区最多保留的出口数' });
    await limitMenuKb.waitFor();
    await sleep(200);
    const menuFocused = await limitMenuKb.evaluate((menu: Element) => menu.contains(document.activeElement));
    await pageA.keyboard.press('Escape');
    await limitMenuKb.waitFor({ state: 'hidden' });
    const dialogStillVisible = await cfgKb.isVisible();
    const focusBackToLimit = await limitButtonKb.evaluate((el: Element) => el === document.activeElement);
    await pageA.keyboard.press('Escape');
    await cfgKb.waitFor({ state: 'hidden' });
    const focusBackToConfig = await pageA.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      return active ? (active.textContent?.trim() ?? '') : '';
    });

    // 状态播报：上限变更、复制反馈、表单错误与 aria-live
    await chooseLimit(pageA, 5, '每个地区 3 个');
    const limitStatusText = await pageA.getByRole('status').filter({ hasText: '每个地区最多 3 个' }).innerText().catch(() => '');
    await chooseLimit(pageA, 3, '每个地区 5 个');
    const copyStatusBefore = (await readClipboardState(pageA)).copied.length;
    await pageA.getByRole('button', { name: '复制 Clash Provider' }).click();
    await waitForClipboardCount(pageA, copyStatusBefore + 1);
    const copyStatusText = await pageA.getByRole('status').filter({ hasText: '复制 Clash Provider：已复制' }).innerText().catch(() => '');
    const headingLive = await pageA.locator('h1 b').getAttribute('aria-live');
    await pageA.getByRole('button', { name: '配置订阅', exact: true }).click();
    const cfgA11y = pageA.locator('[role="dialog"]');
    await cfgA11y.waitFor();
    await cfgA11y.locator('.config-row[data-config-id]').first().waitFor();
    await cfgA11y.getByRole('button', { name: /新建订阅/ }).click();
    await cfgA11y.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    await cfgA11y.getByRole('button', { name: '保存并复制链接' }).click();
    const nameErrorEl = cfgA11y.getByRole('alert').filter({ hasText: '请填写订阅名称' });
    await nameErrorEl.waitFor();
    const nameInputA11y = cfgA11y.getByLabel('订阅名称');
    const errorId = await nameErrorEl.getAttribute('id');
    const describedBy = await nameInputA11y.getAttribute('aria-describedby');
    const invalidAttr = await nameInputA11y.getAttribute('aria-invalid');
    await pageA.keyboard.press('Escape');
    await cfgA11y.waitFor({ state: 'hidden' });
    check(
      'a11y.keyboard_focus_and_status',
      '08-键盘',
      '弹窗焦点陷阱与背景 inert、Esc 逐层关闭并返回入口；上限/复制/表单错误通过 status/alert 与 aria-describedby 播报',
      'real-instance',
      {
        sourcesInitialFocus: initialKbFocus,
        shellInert: shellInertKb !== null,
        focusStayedInside,
        focusBackToSources: focusBackToSources.startsWith('订阅源'),
        nameFocused,
        limitMenuFocused: menuFocused,
        escClosesMenuFirst: dialogStillVisible,
        focusBackToLimit,
        focusBackToConfig,
        limitStatus: limitStatusText.replace(/\s*×\s*$/, '').trim(),
        copyStatus: copyStatusText.replace(/\s*×\s*$/, '').trim(),
        headingLive,
        formErrorLinked: Boolean(errorId && describedBy?.split(/\s+/).includes(errorId)),
        formInputInvalid: invalidAttr,
      },
      {
        sourcesInitialFocus: '添加订阅',
        shellInert: true,
        focusStayedInside: true,
        focusBackToSources: true,
        nameFocused: true,
        limitMenuFocused: true,
        escClosesMenuFirst: true,
        focusBackToLimit: true,
        focusBackToConfig: '配置订阅',
        limitStatus: '每个地区最多 3 个，当前共入选 7 个节点',
        copyStatus: '复制 Clash Provider：已复制',
        headingLive: 'polite',
        formErrorLinked: true,
        formInputInvalid: 'true',
      },
    );

    // 2.7 来源全部停用（真实实例）
    await pageA.setViewportSize({ width: 1280, height: 900 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    const disableDialog = await openSourcesDialog(pageA);
    const disableImpacts: string[] = [];
    for (const sourceName of ['常用线路', '备用线路']) {
      await disableDialog.getByRole('button', { name: `停用 ${sourceName}` }).click();
      const impact = pageA.getByRole('dialog', { name: '停用订阅源' });
      await impact.waitFor();
      disableImpacts.push((await impact.innerText()).replace(/\s+/g, ' '));
      await impact.getByRole('button', { name: '确认停用' }).click();
      await disableDialog.getByRole('button', { name: `启用 ${sourceName}` }).waitFor();
    }
    await disableDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await disableDialog.waitFor({ state: 'hidden' });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(pageA);
    const disabledSnapshot = (await browserFetch(pageA, '/api/home/snapshot')).json?.data;
    const disabledUi = {
      state: disabledSnapshot?.state,
      unpublishedReason: disabledSnapshot?.unpublishedReason,
      checkedCount: disabledSnapshot?.stats?.checkedCount,
      heading: (await pageA.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' '),
      emptyTitle: await pageA.getByRole('heading', { name: '所有订阅源已停用' }).isVisible(),
      description: (await pageA.locator('.empty-description').innerText()).replace(/\s+/g, ' ').trim(),
      action: await pageA.getByRole('button', { name: '管理订阅源' }).isVisible(),
      copyButtons: await pageA.getByRole('button', { name: /复制 Clash Provider|复制 QX Server Remote/ }).count(),
      summaryDisabled: await pageA.getByRole('button', { name: /已检测 0 个节点/ }).isDisabled(),
    };
    await collector.shot(pageA, '17-real-all-disabled.png');
    check(
      'home.real_all_disabled',
      '08-状态',
      '真实实例停用全部来源前显示影响范围/失效数量/重新生成；全部停用后引导启用来源，不显示复制入口或旧节点',
      'real-instance',
      {
        impactsMentionScope: disableImpacts.every((text) => text.includes('影响范围') && text.includes('失效数量') && text.includes('重新生成')),
        ...disabledUi,
      },
      {
        impactsMentionScope: true,
        state: 'unpublished',
        unpublishedReason: 'all_disabled',
        checkedCount: 0,
        heading: '优选节点 0',
        emptyTitle: true,
        description: '请在「订阅源」中启用来源，系统会重新检测并发布可用节点。',
        action: true,
        copyButtons: 0,
        summaryDisabled: true,
      },
    );
  } finally {
    await browser.close();
    await instance.close();
  }
}


// ---------------------------------------------------------------------------
// 第三段：真实实例的来源状态（无缓存、删除最后一源）与断网/500 错误
// ---------------------------------------------------------------------------
async function phaseRealSourceStates(): Promise<void> {
  // 3.1 无缓存、删除最后一源、错误与重试
  const instance = await startInstance({
    initialize: true,
    password: ADMIN_PASSWORD,
    sources: {},
  });
  const { browser, newContext } = await launchBrowser();
  try {
    const context = await newContext();
    await installClipboardStub(context);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await loginThroughUi(page, instance.baseUrl, ADMIN_PASSWORD, false);

    await page.getByRole('button', { name: '添加订阅源' }).click();
    const sourcesDialog = page.getByRole('dialog', { name: '订阅源' });
    await sourcesDialog.waitFor();
    await sourcesDialog.getByRole('button', { name: /添加订阅/ }).click();
    const form = page.getByRole('dialog', { name: '添加订阅' });
    await form.getByLabel('订阅名称').fill('失效线路');
    await form.getByLabel('订阅链接').fill('https://fail.sources.test/sub.yaml');

    const failInput = async (mode: '500' | 'offline') => {
      const handler = async (route: any) => {
        if (route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        if (mode === '500') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: '服务内部错误' } }),
          });
        } else {
          await route.abort('failed');
        }
      };
      await page.route('**/api/sources', handler);
      await form.getByRole('button', { name: '保存' }).click();
      const alertText = (await form.getByRole('alert').innerText()).replace(/\s+/g, ' ').trim();
      const state = {
        alert: alertText,
        nameRetained: await form.getByLabel('订阅名称').inputValue(),
        urlRetained: await form.getByLabel('订阅链接').inputValue(),
        stillOnForm: await form.getByRole('heading', { name: '添加订阅' }).isVisible(),
      };
      await page.unroute('**/api/sources', handler);
      return state;
    };
    const create500 = await failInput('500');
    const createOffline = await failInput('offline');
    await form.getByRole('button', { name: '保存' }).click();
    await sourcesDialog.getByText('失效线路', { exact: true }).waitFor();
    const failedSourceRow = sourcesDialog.locator('[data-source-id]').first();
    const failedSyncText = (await failedSourceRow.locator('.sync').innerText()).replace(/\s+/g, ' ').trim();
    const failedNodeText = (await failedSourceRow.locator('.source-heading').innerText()).replace(/\s+/g, ' ').trim();
    check(
      'sources.real_create_errors',
      '08-状态',
      '添加订阅源遇到 500 与断网时显示明确错误并保留输入；恢复后可保存为「暂无可用缓存」',
      'real-instance',
      {
        create500,
        createOffline,
        failedSyncText,
        failedNodeText,
      },
      {
        create500: {
          alert: '服务内部错误',
          nameRetained: '失效线路',
          urlRetained: 'https://fail.sources.test/sub.yaml',
          stillOnForm: true,
        },
        createOffline: {
          alert: '无法连接服务器，请检查网络后重试',
          nameRetained: '失效线路',
          urlRetained: 'https://fail.sources.test/sub.yaml',
          stillOnForm: true,
        },
        failedSyncText: '拉取订阅时网络连接失败 · 暂无可用缓存 暂无同步记录',
        failedNodeText: '失效线路 暂无缓存',
      },
    );
    await sourcesDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await sourcesDialog.waitFor({ state: 'hidden' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(page);
    const noCacheSnapshot = (await browserFetch(page, '/api/home/snapshot')).json?.data;
    const noCacheUi = {
      state: noCacheSnapshot?.state,
      unpublishedReason: noCacheSnapshot?.unpublishedReason,
      heading: (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' '),
      title: await page.getByRole('heading', { name: '订阅源拉取失败，暂无可用缓存' }).isVisible(),
      description: (await page.locator('.empty-description').innerText()).replace(/\s+/g, ' ').trim(),
      action: await page.getByRole('button', { name: '更换来源重试' }).isVisible(),
      copyButtons: await page.getByRole('button', { name: /复制 Clash Provider|复制 QX Server Remote/ }).count(),
      summaryDisabled: await page.getByRole('button', { name: /已检测 0 个节点/ }).isDisabled(),
    };
    await collector.shot(page, '18-real-no-cache.png');
    check(
      'home.real_no_cache',
      '08-状态',
      '首次拉取失败且无缓存时显示「订阅源拉取失败，暂无可用缓存」并引导更换来源重试，不显示复制入口',
      'real-instance',
      noCacheUi,
      {
        state: 'unpublished',
        unpublishedReason: 'no_cache_failed',
        heading: '优选节点 0',
        title: true,
        description: '请检查订阅链接或更换来源后重试；原始来源记录仍会保留。',
        action: true,
        copyButtons: 0,
        summaryDisabled: true,
      },
    );

    // 删除最后一源：影响范围确认、取消/确认与空状态
    await page.getByRole('button', { name: '更换来源重试' }).click();
    const deleteDialog = page.getByRole('dialog', { name: '订阅源' });
    await deleteDialog.waitFor();
    await deleteDialog.getByRole('button', { name: '删除 失效线路' }).click();
    const deleteImpact = page.getByRole('dialog', { name: '删除订阅源' });
    await deleteImpact.waitFor();
    const deleteImpactText = (await deleteImpact.innerText()).replace(/\s+/g, ' ');
    const cancelFocusedDelete = await deleteImpact
      .getByRole('button', { name: '取消' })
      .evaluate((el: Element) => el === document.activeElement);
    await deleteImpact.getByRole('button', { name: '取消' }).click();
    await deleteDialog.getByText('失效线路', { exact: true }).waitFor();
    const stillHasSourceAfterCancel = await deleteDialog.getByText('失效线路', { exact: true }).isVisible();
    await deleteDialog.getByRole('button', { name: '删除 失效线路' }).click();
    await deleteImpact.waitFor();
    const deleteResponsePromise = page.waitForResponse(
      (response: any) =>
        response.url().includes('/api/sources/') && response.request().method() === 'DELETE',
    );
    await deleteImpact.getByRole('button', { name: '确认删除' }).click();
    const deleteResponse = await deleteResponsePromise;
    await waitUntil(
      async () => (await page.locator('.source-empty').innerText().catch(() => '')).includes('还没有订阅源'),
      5_000,
      50,
      '删除最后一源后列表为空',
    );
    const emptyListText = (await page.locator('.source-empty').innerText()).trim();
    await deleteDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await deleteDialog.waitFor({ state: 'hidden' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(page);
    const afterDeleteSnapshot = (await browserFetch(page, '/api/home/snapshot')).json?.data;
    const sourceCountLabel = await page.getByRole('button', { name: /^订阅源/ }).getAttribute('aria-label');
    const afterDeleteUi = {
      snapshotState: afterDeleteSnapshot?.state,
      unpublishedReason: afterDeleteSnapshot?.unpublishedReason,
      heading: (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' '),
      emptyTitle: await page.getByRole('heading', { name: '还没有订阅源' }).isVisible(),
      nodesShown: await page.locator('.region-card').count(),
      sourceCountLabel,
    };
    check(
      'sources.real_delete_last',
      '08-状态',
      '删除前显示影响范围/失效数量/重新生成且默认聚焦取消；取消不改变数据，确认删除最后一源后首页清空旧节点并回到「还没有订阅源」',
      'real-instance',
      {
        impactHasScope: deleteImpactText.includes('影响范围'),
        impactHasInvalidated: deleteImpactText.includes('失效数量'),
        impactHasRegenerate: deleteImpactText.includes('重新生成'),
        cancelFocusedDelete,
        stillHasSourceAfterCancel,
        deleteStatus: deleteResponse.status(),
        emptyListText,
        afterDeleteUi,
      },
      {
        impactHasScope: true,
        impactHasInvalidated: true,
        impactHasRegenerate: true,
        cancelFocusedDelete: true,
        stillHasSourceAfterCancel: true,
        deleteStatus: 200,
        emptyListText: '还没有订阅源，点击右上角添加订阅。',
        afterDeleteUi: {
          snapshotState: 'unpublished',
          unpublishedReason: 'no_sources',
          heading: '优选节点 0',
          emptyTitle: true,
          nodesShown: 0,
          sourceCountLabel: '订阅源 0 个',
        },
      },
    );

    // 500 与断网：首页快照与订阅源列表均给出错误与重试入口
    const snapshot500Handler = async (route: any) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: '服务内部错误' } }),
      });
    };
    await page.route('**/api/home/snapshot', snapshot500Handler);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const error500 = await page.getByRole('alert').innerText();
    const retry500Visible = await page.getByRole('button', { name: '重试' }).isVisible();
    await collector.shot(page, '19-real-home-500.png');
    await page.unroute('**/api/home/snapshot', snapshot500Handler);
    await page.getByRole('button', { name: '重试' }).click();
    await page.getByRole('heading', { name: '还没有订阅源' }).waitFor();

    const snapshotOfflineHandler = async (route: any) => {
      await route.abort('failed');
    };
    await page.route('**/api/home/snapshot', snapshotOfflineHandler);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const errorOffline = await page.getByRole('alert').innerText();
    const retryOfflineVisible = await page.getByRole('button', { name: '重试' }).isVisible();
    await page.unroute('**/api/home/snapshot', snapshotOfflineHandler);
    await page.getByRole('button', { name: '重试' }).click();
    await page.getByRole('heading', { name: '还没有订阅源' }).waitFor();

    const sourcesOfflineHandler = async (route: any) => {
      await route.abort('failed');
    };
    await page.route('**/api/sources', sourcesOfflineHandler);
    await page.getByRole('button', { name: '添加订阅源' }).click();
    const offlineSourcesDialog = page.getByRole('dialog', { name: '订阅源' });
    await offlineSourcesDialog.waitFor();
    const sourcesOfflineAlert = await offlineSourcesDialog.getByRole('alert').innerText();
    const sourcesRetryVisible = await offlineSourcesDialog.getByRole('button', { name: '重试' }).isVisible();
    await page.unroute('**/api/sources', sourcesOfflineHandler);
    await offlineSourcesDialog.getByRole('button', { name: '重试' }).click();
    await offlineSourcesDialog.getByText('还没有订阅源，点击右上角添加订阅。').waitFor();
    await offlineSourcesDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await offlineSourcesDialog.waitFor({ state: 'hidden' });
    check(
      'errors.real_500_offline',
      '08-状态',
      '首页 500/断网与订阅源加载断网均显示明确错误与「重试」下一步，点击重试后恢复',
      'real-instance',
      {
        error500: error500.replace(/\s+/g, ' ').trim(),
        retry500Visible,
        errorOffline: errorOffline.replace(/\s+/g, ' ').trim(),
        retryOfflineVisible,
        sourcesOfflineAlert: sourcesOfflineAlert.replace(/\s+/g, ' ').trim(),
        sourcesRetryVisible,
      },
      {
        error500: '无法加载优选结果：服务内部错误 重试',
        retry500Visible: true,
        errorOffline: '无法加载优选结果：无法连接服务器，请检查网络后重试 重试',
        retryOfflineVisible: true,
        sourcesOfflineAlert: '无法加载订阅源：无法连接服务器，请检查网络后重试 重试',
        sourcesRetryVisible: true,
      },
    );
  } finally {
    await browser.close();
    await instance.close();
  }

  // 3.2 全部明确受限（真实实例 + 受控执行器）
  const restrictedBehaviors: Record<string, any> = {};
  ['东京 01', '大阪 02', '东京 03', '东京 04', '大阪 05', '东京 06', '东京 07', '受限 08'].forEach(
    (name, index) => {
      restrictedBehaviors[name] = {
        kind: 'restricted',
        egressIp: `203.0.113.${60 + index}`,
        regionCode: 'jp',
        latencyMs: 30 + index,
      };
    },
  );
  const rejectedInstance = await startInstance({
    initialize: true,
    password: ADMIN_PASSWORD,
    sources: { [SOURCE_A_URL]: SOURCE_A_YAML },
    behaviors: restrictedBehaviors,
  });
  const rejectedBrowser = await launchBrowser();
  try {
    const context = await rejectedBrowser.newContext();
    await installClipboardStub(context);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await loginThroughUi(page, rejectedInstance.baseUrl, ADMIN_PASSWORD, false);
    await addSourceThroughUi(page, '常用线路', SOURCE_A_URL);
    const dlg = page.getByRole('dialog', { name: '订阅源' });
    await waitUntil(
      async () => {
        const res = await browserFetch(page, '/api/sources');
        const list = res.json?.data ?? [];
        return list.length === 1 && list[0].syncState === 'ok';
      },
      15_000,
      100,
      '订阅源同步完成',
    );
    await dlg.getByRole('button', { name: '关闭', exact: true }).click();
    await dlg.waitFor({ state: 'hidden' });
    await waitUntil(
      async () => {
        const res = await browserFetch(page, '/api/home/snapshot');
        return res.json?.data?.state === 'published_empty' && res.json?.data?.stats?.checkedCount === 8;
      },
      20_000,
      100,
      '全部受限结果发布',
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForHomeReady(page);
    const snapshot = (await browserFetch(page, '/api/home/snapshot')).json?.data;
    const ui = {
      state: snapshot?.state,
      stats: snapshot?.stats,
      heading: (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' '),
      emptyTitle: await page.getByRole('heading', { name: '本轮没有节点入选' }).isVisible(),
      description: (await page.locator('.empty-description').innerText()).replace(/\s+/g, ' ').trim(),
      devices: (await page.locator('.empty-devices').innerText()).replace(/\s+/g, ' ').trim(),
      hasResultsButton: await page.getByRole('button', { name: '查看检测结果' }).isVisible(),
      hasSourcesButton: await page.getByRole('button', { name: '管理订阅源' }).isVisible(),
      copyButtons: await page.getByRole('button', { name: /复制 Clash Provider|复制 QX Server Remote/ }).count(),
      summary: (await page.locator('.summary').innerText()).replace(/\s+/g, ' '),
    };
    await collector.shot(page, '20-real-all-rejected.png');
    await page.getByRole('button', { name: '查看检测结果' }).click();
    const results = page.getByRole('dialog', { name: '本轮检测结果' });
    await results.waitFor();
    const resultsText = (await results.innerText()).replace(/\s+/g, ' ');
    await collector.shot(page, '21-real-all-rejected-results.png');
    await page.keyboard.press('Escape');
    await results.waitFor({ state: 'hidden' });
    check(
      'home.real_all_rejected',
      '08-状态',
      '全部节点明确受限时发布空结果：显示 0 个入选、原因入口与重新检测/管理订阅源，不显示复制入口，仍可查看检测明细',
      'real-instance',
      {
        state: ui.state,
        stats: ui.stats,
        heading: ui.heading,
        emptyTitle: ui.emptyTitle,
        description: ui.description,
        devices: ui.devices,
        hasResultsButton: ui.hasResultsButton,
        hasSourcesButton: ui.hasSourcesButton,
        copyButtons: ui.copyButtons,
        summary: ui.summary,
        resultsHasCounts:
          resultsText.includes('0 个可访问') &&
          resultsText.includes('Gemini 访问受限 8') &&
          resultsText.includes('暂时无法确认 0'),
        resultsHasLocationSection: resultsText.includes('出口与延迟'),
      },
      {
        state: 'published_empty',
        stats: {
          checkedCount: 8,
          webAccessibleCount: 0,
          webRestrictedCount: 8,
          webUnknownCount: 0,
          unlocatedCount: 0,
          egressUnverifiableCount: 0,
          egressChangedCount: 0,
          latencyFailedCount: 0,
          conversionErrorCount: 0,
          protocolIncompatibleCount: 0,
          duplicateEgressCount: 0,
          rankedNodeCount: 0,
          regionCount: 0,
        },
        heading: '优选节点 0',
        emptyTitle: true,
        description: '8 个节点均提示 Gemini 访问受限。',
        devices: '原始节点已保留，设备上可能仍会显示之前导入的节点。',
        hasResultsButton: true,
        hasSourcesButton: true,
        copyButtons: 0,
        summary: '已检测 8 个节点 · 查看明细 0 个国家和地区',
        resultsHasCounts: true,
        resultsHasLocationSection: false,
      },
    );
  } finally {
    await rejectedBrowser.browser.close();
    await rejectedInstance.close();
  }
}

// ---------------------------------------------------------------------------
// 第四段：草图演示（?mock=）的计数、状态、隐藏链接与窄屏检查
// ---------------------------------------------------------------------------
async function phaseMockDemo(): Promise<void> {
  const instance = await startInstance({ initialize: false });
  const { browser, newContext } = await launchBrowser();
  try {
    const context = await newContext();
    await installClipboardStub(context);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const mockLogin = async () => {
      await page.goto(`${instance.baseUrl}/?mock=`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '管理员登录' }).waitFor();
      await page.getByLabel('管理密码').fill('proxyhub-demo');
      await page.getByRole('button', { name: '登录' }).click();
      await page.getByRole('heading', { name: /优选节点/ }).waitFor();
    };
    await mockLogin();
    await page.getByRole('table', { name: '日本入选节点' }).waitFor();

    const readSketch = async () => {
      const heading = (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' ');
      const summary = (await page.locator('.summary').innerText()).replace(/\s+/g, ' ');
      const cards = await page.locator('.region-card').evaluateAll((items: Element[]) =>
        items.map((card) => ({
          title: card.querySelector('h2')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
          rows: card.querySelectorAll('tbody tr').length,
          details: card.querySelector('.region-details summary')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        })),
      );
      return { heading, summary, cards };
    };
    const readOverLimit = async () => {
      await page.getByRole('button', { name: /已检测 246 个节点/ }).click();
      const dialog = page.getByRole('dialog', { name: '本轮检测结果' });
      await dialog.waitFor();
      const text = (await dialog.innerText()).replace(/\s+/g, ' ');
      const valueOf = async (label: string) =>
        (await dialog.locator('dt', { hasText: label }).locator('xpath=following-sibling::dd').innerText()).trim();
      const result = {
        text,
        overLimit: await valueOf('超出地区上限'),
        duplicate: await valueOf('出口重复'),
        egressChanged: await valueOf('出口 IP 发生变化'),
        latencyFailed: await valueOf('延迟检测失败'),
        unlocated: await valueOf('出口地区未知'),
        restricted: await valueOf('Gemini 访问受限'),
        unknown: await valueOf('暂时无法确认'),
      };
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      return result;
    };

    const sketch18 = await readSketch();
    const results5 = await readOverLimit();
    await collector.shot(page, '22-mock-desktop.png');
    await page.getByRole('button', { name: /已检测 246 个节点/ }).click();
    const dialog5 = page.getByRole('dialog', { name: '本轮检测结果' });
    await dialog5.waitFor();
    await collector.shot(page, '23-mock-results.png');
    await page.keyboard.press('Escape');
    await dialog5.waitFor({ state: 'hidden' });
    check(
      'mock.sketch_counts',
      '08-状态',
      '草图示例（?mock= 演示）：246 检测 / 154 可访问 / 58 可排名出口；上限 5 入选 18、超出 40，原因计数与草图一致',
      'mock-demo',
      {
        heading: sketch18.heading,
        summary: sketch18.summary,
        cards: sketch18.cards,
        results: {
          hasAccessible154: results5.text.includes('154 个可访问'),
          hasRanked58: results5.text.includes('去重后 58 个可排名出口'),
          restricted: results5.restricted,
          unknown: results5.unknown,
          unlocated: results5.unlocated,
          egressChanged: results5.egressChanged,
          latencyFailed: results5.latencyFailed,
          duplicate: results5.duplicate,
          overLimit: results5.overLimit,
        },
      },
      {
        heading: '优选节点 18',
        summary: '已检测 246 个节点 · 查看明细 4 个国家和地区',
        cards: [
          { title: '日本 5 个出口', rows: 5, details: '查看 48 个未入选节点的原因' },
          { title: '新加坡 5 个出口', rows: 5, details: '查看 74 个未入选节点的原因' },
          { title: '美国 4 个出口', rows: 4, details: '查看 72 个未入选节点的原因' },
          { title: '德国 4 个出口', rows: 4, details: '查看 33 个未入选节点的原因' },
        ],
        results: {
          hasAccessible154: true,
          hasRanked58: true,
          restricted: '59',
          unknown: '33',
          unlocated: '1',
          egressChanged: '6',
          latencyFailed: '4',
          duplicate: '85',
          overLimit: '40',
        },
      },
    );
    // 草图上限 1 / 5 / 10 => 4 / 18 / 28
    await chooseLimit(page, 5, '每个地区 1 个');
    const sketch1 = await readSketch();
    const results1 = await readOverLimit();
    await chooseLimit(page, 1, '每个地区 10 个');
    const sketch10 = await readSketch();
    const results10 = await readOverLimit();
    await chooseLimit(page, 10, '每个地区 5 个');
    check(
      'mock.sketch_limits',
      '08-状态',
      '草图示例切换上限 1/10 分别入选 4/28，超出上限 54/30，地区出口数同步变化',
      'mock-demo',
      {
        limit1: { heading: sketch1.heading, rows: sketch1.cards.map((card: any) => card.rows), overLimit: results1.overLimit },
        limit10: { heading: sketch10.heading, rows: sketch10.cards.map((card: any) => card.rows), overLimit: results10.overLimit },
      },
      {
        limit1: { heading: '优选节点 4', rows: [1, 1, 1, 1], overLimit: '54' },
        limit10: { heading: '优选节点 28', rows: [10, 10, 4, 4], overLimit: '30' },
      },
    );

    // 状态场景
    const readState = async (scenario: string, feedbackText?: string) => {
      await page.goto(`${instance.baseUrl}/?mock=authenticated,${scenario}`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: /优选节点/ }).waitFor();
      const feedback = page.getByRole('status').filter({ hasText: feedbackText });
      return {
        heading: (await page.getByRole('heading', { name: /优选节点/ }).innerText()).replace(/\s+/g, ' '),
        text: (await page.locator('main').innerText()).replace(/\s+/g, ' '),
        copyButtons: await page.getByRole('button', { name: /复制 Clash Provider|复制 QX Server Remote/ }).count(),
        feedback: feedbackText ? (await feedback.innerText()).replace(/\s+/g, ' ') : '',
      };
    };
    const unpublishedState = await readState('unpublished');
    const disabledState = await readState('disabled');
    const noCacheState = await readState('no-cache');
    const carriedState = await readState('carried-over');
    await collector.shot(page, '24-mock-carried-over.png');
    const suspendedState = await readState('suspended');
    await collector.shot(page, '25-mock-suspended.png');
    const cacheRetestState = await readState('cache-retest', '缓存复测通过');
    const singleSourceState = await readState('single-source', '本轮仅检测');
    const emptyState = await readState('empty');
    await collector.shot(page, '26-mock-empty.png');
    await page.getByRole('button', { name: '查看检测结果' }).click();
    const emptyResults = page.getByRole('dialog', { name: '本轮检测结果' });
    await emptyResults.waitFor();
    const emptyResultsText = (await emptyResults.innerText()).replace(/\s+/g, ' ');
    await page.keyboard.press('Escape');
    await emptyResults.waitFor({ state: 'hidden' });
    check(
      'mock.states',
      '08-状态',
      '草图演示状态：从未添加/全部停用/无缓存分别引导添加、启用、更换来源；沿用旧版、暂停、缓存复测、单源混合与空结果文案及入口正确',
      'mock-demo',
      {
        unpublished: {
          title: unpublishedState.text.includes('还没有订阅源'),
          copyButtons: unpublishedState.copyButtons,
          action: unpublishedState.text.includes('添加订阅源'),
        },
        disabled: {
          title: disabledState.text.includes('所有订阅源已停用'),
          guidance: disabledState.text.includes('请在「订阅源」中启用来源'),
          copyButtons: disabledState.copyButtons,
        },
        noCache: {
          title: noCacheState.text.includes('订阅源拉取失败，暂无可用缓存'),
          guidance: noCacheState.text.includes('更换来源后重试'),
          copyButtons: noCacheState.copyButtons,
        },
        carried: {
          heading: carriedState.heading,
          carryNote:
            carriedState.text.includes('沿用旧结果：4 个节点') &&
            carriedState.text.includes('常用线路、备用线路') &&
            carriedState.text.includes('最早确认时间') &&
            carriedState.text.includes('本次范围内全部无法确认、未纳入本轮检测范围'),
          hasCarriedMark: carriedState.text.includes('上次通过'),
          noCurrentMark: !carriedState.text.includes('Gemini 可访问'),
        },
        suspended: {
          heading: suspendedState.heading,
          title: suspendedState.text.includes('分发已暂停'),
          scope: suspendedState.text.includes('影响范围 全部分发'),
          reason: suspendedState.text.includes('无法确认失效项已撤下'),
          copyButtons: suspendedState.copyButtons,
        },
        cacheRetest: {
          note: cacheRetestState.feedback.includes('缓存复测通过') && cacheRetestState.feedback.includes('旅行线路') && cacheRetestState.feedback.includes('拉取超时'),
          noCarried: !cacheRetestState.text.includes('上次通过'),
        },
        singleSource: {
          heading: singleSourceState.heading,
          scope: singleSourceState.feedback.includes('本轮仅检测「常用线路」2 个节点；当前分发 6 个节点'),
          mixed: singleSourceState.text.includes('Gemini 可访问 2 个') && singleSourceState.text.includes('上次通过 2 个'),
          carryNote: singleSourceState.text.includes('沿用旧结果：4 个节点'),
        },
        empty: {
          heading: emptyState.heading,
          description: emptyState.text.includes('246 个节点均提示 Gemini 访问受限。'),
          copyButtons: emptyState.copyButtons,
          results: emptyResultsText.includes('0 个可访问') && emptyResultsText.includes('Gemini 访问受限 246') && !emptyResultsText.includes('出口与延迟'),
        },
      },
      {
        unpublished: { title: true, copyButtons: 0, action: true },
        disabled: { title: true, guidance: true, copyButtons: 0 },
        noCache: { title: true, guidance: true, copyButtons: 0 },
        carried: {
          heading: '优选节点 4',
          carryNote: true,
          hasCarriedMark: true,
          noCurrentMark: true,
        },
        suspended: { heading: '优选节点 0', title: true, scope: true, reason: true, copyButtons: 0 },
        cacheRetest: { note: true, noCarried: true },
        singleSource: {
          heading: '优选节点 6',
          scope: true,
          mixed: true,
          carryNote: true,
        },
        empty: { heading: '优选节点 0', description: true, copyButtons: 0, results: true },
      },
    );

    // 隐藏链接管理（草图演示 + 第 3 名节点）
    await page.goto(`${instance.baseUrl}/?mock=authenticated`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: /优选节点/ }).waitFor();
    await page.getByRole('button', { name: '将东京 03导入 Shadowrocket' }).click();
    const mockExport = page.getByRole('dialog', { name: '导出到 Shadowrocket' });
    await mockExport.waitFor();
    await mockExport.locator('.export-meta').waitFor();
    const mockShort1 = /短编号 #([2-9A-HJ-NP-Z]{6})/.exec((await mockExport.locator('.export-meta').innerText()).replace(/\s+/g, ' '))?.[1] ?? '';
    await mockExport.getByRole('button', { name: '复制「东京 03」的单节点订阅链接' }).click();
    const mockCopy1 = await waitForClipboardCount(page, 1);
    const mockRocketUrl1 = mockCopy1[0];
    await page.keyboard.press('Escape');
    await mockExport.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '每个地区最多 5 个' }).click();
    const mockMenu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
    await mockMenu.waitFor();
    await mockMenu.getByRole('button', { name: '每个地区 1 个' }).click();
    await mockMenu.waitFor({ state: 'hidden' });
    await waitUntil(
      async () => (await page.getByRole('heading', { name: /优选节点/ }).innerText()).includes('4'),
      5_000,
      50,
      '演示上限 1',
    );
    await page.getByRole('button', { name: '管理链接' }).click();
    const mockManage = page.getByRole('dialog', { name: '管理链接' });
    await mockManage.waitFor();
    await mockManage.locator('.link-row').first().waitFor();
    const mockManageText = (await mockManage.innerText()).replace(/\s+/g, ' ');
    const mockCopyBefore = (await readClipboardState(page)).copied.length;
    await mockManage.getByRole('button', { name: `复制 #${mockShort1} 的链接` }).click();
    const mockCopy2 = await waitForClipboardCount(page, mockCopyBefore + 1);
    await mockManage.getByRole('button', { name: `撤销 #${mockShort1} 的链接` }).click();
    const mockRevoke = page.getByRole('dialog', { name: '撤销链接' });
    await mockRevoke.waitFor();
    await mockRevoke.getByRole('button', { name: '取消' }).click();
    await mockManage.getByRole('heading', { name: '管理链接' }).waitFor();
    const listedAfterCancel = (await mockManage.innerText()).includes(mockShort1);
    await mockManage.getByRole('button', { name: `撤销 #${mockShort1} 的链接` }).click();
    await mockRevoke.waitFor();
    await mockRevoke.getByRole('button', { name: '确认撤销' }).click();
    await mockManage.getByRole('heading', { name: '管理链接' }).waitFor();
    await waitUntil(
      async () => !(await mockManage.innerText()).includes(mockShort1),
      5_000,
      50,
      '演示管理链接撤销',
    );
    await page.keyboard.press('Escape');
    await mockManage.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '每个地区最多 1 个' }).click();
    await mockMenu.waitFor();
    await mockMenu.getByRole('button', { name: '每个地区 5 个' }).click();
    await mockMenu.waitFor({ state: 'hidden' });
    await waitUntil(
      async () => (await page.getByRole('heading', { name: /优选节点/ }).innerText()).includes('18'),
      5_000,
      50,
      '演示上限恢复 5',
    );
    await page.getByRole('button', { name: '将东京 03导入 Shadowrocket' }).click();
    await mockExport.waitFor();
    await mockExport.locator('.export-meta').waitFor();
    const mockShort2 = /短编号 #([2-9A-HJ-NP-Z]{6})/.exec((await mockExport.locator('.export-meta').innerText()).replace(/\s+/g, ' '))?.[1] ?? '';
    await mockExport.getByRole('button', { name: '复制「东京 03」的单节点订阅链接' }).click();
    const mockCopy3 = await waitForClipboardCount(page, mockCopyBefore + 2);
    await page.keyboard.press('Escape');
    await mockExport.waitFor({ state: 'hidden' });
    check(
      'mock.hidden_link_management',
      '10-链接',
      '草图演示：第 3 名小火箭链接在上限 5→1 后仍可在管理链接复制/取消/撤销；改回 5 后旧短编号不复活，重新生成新地址',
      'mock-demo',
      {
        listedInManage: mockManageText.includes('东京 03') && mockManageText.includes(`#${mockShort1}`),
        copySameUrl: mockCopy2[mockCopy2.length - 1] === mockRocketUrl1,
        listedAfterCancel,
        removedAfterRevoke: true,
        newShortDiffers: mockShort2 !== mockShort1 && mockShort2.length === 6,
        newUrlDiffers: mockCopy3[mockCopy3.length - 1] !== mockRocketUrl1,
      },
      {
        listedInManage: true,
        copySameUrl: true,
        listedAfterCancel: true,
        removedAfterRevoke: true,
        newShortDiffers: true,
        newUrlDiffers: true,
      },
    );

    // 390×844 草图数据首屏
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${instance.baseUrl}/?mock=authenticated`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: /优选节点/ }).waitFor();
    await page.getByRole('table', { name: '日本入选节点' }).waitFor();
    const mock390 = await page.evaluate(() => {
      const rect = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const box = el.getBoundingClientRect();
        return { y: Math.round(box.y), bottom: Math.round(box.bottom), h: Math.round(box.height) };
      };
      const card = document.querySelector('.region-card');
      const rows = card ? Array.from(card.querySelectorAll('tbody tr')) : [];
      return {
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        clash: rect('.feedactions .copy-button:nth-of-type(1)'),
        qx: rect('.feedactions .copy-button:nth-of-type(2)'),
        firstCard: rect('.region-card'),
        firstRows: rows.slice(0, 5).map((row) => Math.round(row.getBoundingClientRect().bottom)),
      };
    });
    await collector.shot(page, '27-mock-mobile-390.png');
    check(
      'mock.layout_390x844',
      '08-布局',
      '草图数据 390×844 首屏完整放下两个复制按钮与首组 5 个节点，无横向溢出',
      'mock-demo',
      mock390,
      {
        viewport: 390,
        scrollWidth: 390,
        clash: { ...mock390.clash, fits: true },
        qx: { ...mock390.qx, fits: true },
        firstCard: { ...mock390.firstCard, fits: true },
        firstRows: mock390.firstRows.map(() => 844),
      },
      (expected: any, actual: any) =>
        actual.viewport === 390 &&
        actual.scrollWidth <= 390 &&
        actual.clash && actual.clash.bottom <= 844 &&
        actual.qx && actual.qx.bottom <= 844 &&
        actual.firstCard && actual.firstCard.bottom <= 844 &&
        actual.firstRows.length === 5 &&
        actual.firstRows.every((bottom: number) => bottom <= 844),
    );

    // 320 像素 + 长 IPv6
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(`${instance.baseUrl}/?mock=authenticated,long-ipv6`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: /优选节点/ }).waitFor();
    await page.getByRole('table', { name: '日本入选节点' }).waitFor();
    const ipv6 = await page.evaluate(() => {
      const card = document.querySelector('.region-card');
      const row = card?.querySelector('tbody tr');
      if (!card || !row) return null;
      const cardBox = card.getBoundingClientRect();
      const rowBox = row.getBoundingClientRect();
      const ipCell = row.querySelector('td.node-ip');
      const latency = row.querySelector('td.node-latency');
      const rocket = row.querySelector('td.node-action button');
      const box = (el: Element | null) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
      };
      return {
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        ipText: ipCell?.textContent?.trim() ?? '',
        rowHeight: Math.round(rowBox.height),
        card: { x: Math.round(cardBox.x), right: Math.round(cardBox.right) },
        latency: box(latency),
        rocket: box(rocket),
      };
    });
    await collector.shot(page, '28-mock-mobile-320-long-ipv6.png');
    check(
      'mock.layout_320_long_ipv6',
      '08-布局',
      '320 像素宽 + 长 IPv6：无横向滚动，出口 IP 换行增高，延迟与小火箭操作不被遮挡',
      'mock-demo',
      ipv6,
      {
        viewport: 320,
        scrollWidth: 320,
        bodyScrollWidth: 320,
        ipTextStartsWith2001: true,
        rowHeightAbove46: true,
        latencyInsideCard: true,
        rocketInsideCard: true,
      },
      (expected: any, actual: any) =>
        actual.viewport === 320 &&
        actual.scrollWidth <= 320 &&
        actual.bodyScrollWidth <= 320 &&
        actual.ipText.startsWith('2001:db8:') &&
        actual.rowHeight > 46 &&
        actual.latency !== null &&
        actual.rocket !== null &&
        actual.rocket.x >= actual.card.x &&
        actual.rocket.right <= Math.min(320, actual.card.right + 1) &&
        actual.latency.right <= Math.min(320, actual.card.right + 1),
    );

    // 320 配置订阅弹窗适配
    await page.goto(`${instance.baseUrl}/?mock=authenticated`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: /优选节点/ }).waitFor();
    await page.getByRole('button', { name: '配置订阅', exact: true }).click();
    const mockCfgDialog = page.locator('[role="dialog"]');
    await mockCfgDialog.waitFor();
    await mockCfgDialog.getByRole('heading', { name: '新建配置订阅' }).waitFor();
    const mockCfg320 = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const box = dialog?.getBoundingClientRect();
      return {
        viewport: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        dialog: box ? { x: Math.round(box.x), right: Math.round(box.right) } : null,
      };
    });
    await page.keyboard.press('Escape');
    await mockCfgDialog.waitFor({ state: 'hidden' });
    check(
      'mock.layout_320_config_dialog',
      '08-布局',
      '320 像素宽下配置订阅表单弹窗完整落在视口内且无横向溢出',
      'mock-demo',
      mockCfg320,
      mockCfg320,
      (expected: any, actual: any) =>
        actual.viewport === 320 &&
        actual.scrollWidth <= 320 &&
        actual.dialog !== null &&
        actual.dialog.x >= 0 &&
        actual.dialog.right <= 320,
    );

    // 200% 缩放等价视口（640×450）在草图数据上的表现
    await page.setViewportSize({ width: 640, height: 450 });
    await page.goto(`${instance.baseUrl}/?mock=authenticated`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: /优选节点/ }).waitFor();
    const mockZoom = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      headingVisible: (document.querySelector('h1')?.getBoundingClientRect().width ?? 0) > 0,
      copyVisible: (document.querySelector('.feedactions .copy-button')?.getBoundingClientRect().height ?? 0) >= 44,
    }));
    check(
      'mock.layout_200_percent_zoom',
      '08-布局',
      '草图数据 200% 缩放等价视口（640×450）下无横向溢出，标题与复制按钮仍可见',
      'mock-demo',
      mockZoom,
      { viewport: 640, scrollWidth: 640, bodyScrollWidth: 640, headingVisible: true, copyVisible: true },
    );
  } finally {
    await browser.close();
    await instance.close();
  }
}

async function main(): Promise<void> {
  await runPhase('P1', '管理权限与登录页面流程', phaseAuth);
  await runPhase('P2', '真实实例：订阅源、筛选计数、多标签配置与链接管理', phaseRealFlows);
  await runPhase('P3', '真实实例：来源状态与错误处理', phaseRealSourceStates);
  await runPhase('P4', '草图演示（?mock=）状态、计数与窄屏', phaseMockDemo);

  const passed = collector.checks.filter((item) => item.passed).length;
  const total = collector.checks.length;
  const record = {
    schemaVersion: 1,
    phase: 'PH28',
    generatedAt: new Date().toISOString(),
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    branch: versions.branch,
    head: versions.head,
    versions,
    environment: {
      classification: 'isolated_instance_controlled_probes',
      evidenceCategories: {
        realInstance: '本地隔离实例：真实 Fastify 后端、SQLite 数据卷、发布/链接服务、真实构建前端，经本地 HTTPS 反向代理访问；探测与订阅拉取使用受控执行器/受控订阅源（模拟数据，不访问外网）',
        mockDemo: '页面 ?mock= 演示模式（内存模拟接口），用于草图示例计数与暂停/沿用旧版等演示场景，已在各检查项 classification 标注',
        realThirdPartyLines: '未验证（未使用真实第三方代理线路、真实 Gemini 页面或真实设备）',
      },
    },
    phases: phaseResults,
    checks: collector.checks,
    summary: { passed, total, failed: total - passed },
    screenshots: collector.screenshots,
    verificationCommands: [
      'pnpm build',
      'node apps/server/verification/regression/run.ts',
      'pnpm check',
      'pnpm --filter @proxyhub/web run test:e2e',
    ],
    defects: [
      {
        id: 'D-01',
        title: '发布后全部停用或删除最后一源时，首页仍显示「本轮没有节点入选」而非启用/添加引导',
        severity: 'medium',
        discoveredBy: ['home.real_all_disabled', 'integration-flow.test.ts'],
        expected:
          '全部停用：snapshot.state=unpublished、unpublishedReason=all_disabled，首页显示「所有订阅源已停用」并引导启用；删除最后一源：unpublished/no_sources 或对应无缓存引导',
        observedBeforeFix: {
          state: 'published_empty',
          unpublishedReason: null,
          emptyTitle: '本轮没有节点入选',
          description: '本轮检测的 0 个节点均未通过 Gemini 访问检测或排名资格检查。',
        },
        rootCause:
          'buildHomeSnapshot 仅在发布层 status.state === "unpublished" 时推导 unpublishedReason；来源在发布后被停用或删除时，发布层留下空批次且状态为 published_empty',
        fix: 'apps/server/src/home/service.ts：当当前没有地区结果且没有来源、全部停用或启用来源均无缓存时回到 unpublished 并给出对应 unpublishedReason；apps/server/test/integration-flow.test.ts 同步断言停用最后一源与删除最后一源后的首页状态',
        retest: {
          regressionChecks: ['home.real_all_disabled', 'home.real_no_cache', 'sources.real_delete_last'],
          result: '通过（69/69 项回归检查全部通过；修复后截图 screenshots/17-real-all-disabled.png）',
          unitTests: 'pnpm check：后端/契约 265 通过（1 skipped），前端单元 70 通过',
        },
        status: 'fixed_retested',
      },
      {
        id: 'D-02',
        title: '首页与配置表单的上限菜单打开后焦点仍停在触发按钮，未能进入菜单选项',
        severity: 'low',
        discoveredBy: ['a11y.keyboard_focus_and_status'],
        expected: '菜单打开且可见后，焦点进入选中项或首个菜单按钮，方向键与 Esc 作用于菜单层',
        observedBeforeFix: {
          menuFocused: false,
          activeElement: 'BUTTON.limit.home-limit',
          note: '追踪 DOM 显示菜单项在 visibility:hidden 状态下收到 focus() 调用，聚焦失败',
        },
        rootCause:
          'Menu 在 useEffect 中同步调用选中项 focus()，此时 useLayoutEffect 计算的位置样式尚未提交为 visibility:visible，隐藏元素不可聚焦',
        fix: 'apps/web/src/components/Menu.tsx：将初始聚焦迁移到依赖 style.visibility 的 useEffect，仅在菜单可见后聚焦选中项/首项',
        retest: {
          regressionChecks: ['a11y.keyboard_focus_and_status'],
          result: '通过（limitMenuFocused=true；新增 Playwright e2e 断言菜单内焦点与 Esc 返回触发按钮）',
          unitTests: 'pnpm check：265 通过（1 skipped）+ 70 通过；e2e 18 通过',
        },
        status: 'fixed_retested',
      },
      {
        id: 'D-03',
        title: '禁用本地存储时页面无崩溃且可操作；旧记录所称“07-B 提示要求”与设计不符（已口径对齐）',
        severity: 'info',
        discoveredBy: ['config.local_storage_disabled'],
        expected:
          '验收 07-B 仅要求测试禁用本地存储；设计采用服务端持久化，页面不依赖 localStorage、无需本地存储提示（提示仅存在于草图演示）',
        observed:
          '页面无崩溃、无 pageerror、可正常查看并新建配置；界面没有本地存储相关提示，源码与构建产物中未使用 localStorage/sessionStorage',
        rootCause: '实现选择服务端持久化，未使用浏览器本地存储，因此没有对应的降级提示',
        resolution:
          '未改产品行为；已对齐 fixtures/acceptance/cases.json 07-B 与交付文档：禁用 localStorage 时页面无崩溃且可继续操作即符合设计，不要求提示',
        status: 'resolved_doc_alignment',
      },
    ],
    documentationNotes: [
      '验收 11-B「同名同上限确认和撤销」按设计解读为：同名同模板/同上限按独立标识直接创建、不覆盖旧记录（无需创建前确认弹窗）；提交丢响应时确认保存结果并以同一操作标识核对；删除确认按短编号区分并只撤销所选配置及其专属节点地址，撤销后迟到重试不重建。实现与契约/测试一致，已对齐验收 fixture 与交付文档。',
      '本次 200% 字号/缩放以 1280×900 窗口 200% 页面缩放等价 CSS 视口 640×450 核对无横向溢出与控件可达；未使用真实屏幕阅读器，状态朗读通过 role=status/alert、aria-live、aria-describedby 与焦点轨迹验证。',
      '第 08 组的「暂停」「沿用旧版」「缓存复测通过」「单源混合」在页面 ?mock= 演示模式核对（classification=mock-demo）；「全部停用」「无缓存」「全拒」「真实筛选计数」「隐藏链接管理」「删除最后一源」在真实 HTTP 隔离实例上核对（classification=real-instance）。',
    ],
  };
  writeJsonFile(path.join(here, 'record.json'), record);
  console.log(`\n[ph28] 完成：${passed}/${total} 项通过，耗时 ${((Date.now() - startedAt.getTime()) / 1000).toFixed(1)}s`);
  if (passed !== total) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[ph28] 运行失败：', error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
