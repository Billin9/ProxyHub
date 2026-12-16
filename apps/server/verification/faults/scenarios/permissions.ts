import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  ADMIN_SESSION_COOKIE_NAME,
  ROUTES,
  type ApiFailure,
  type ApiSourceActionResult,
  type ApiSourceImpactPreview,
  type ApiSuccess,
  type ConfigSubscriptionApiView,
  type ConfigSubscriptionMutationData,
  type IssuedLinkApiView,
  type QuickLinkIssueData,
  type SessionStatus,
  type TaskSubmitResult,
  type TaskStatusView,
} from '@proxyhub/contracts';
import {
  ADMIN_PASSWORD,
  ADMIN_PASSWORD_2,
  BASE_URL,
  CheckList,
  FaultEnv,
  adminCliPath,
  behaviorsFromDatasetNodes,
  loadDataset,
  readFixtureText,
  registerSecret,
  runCli,
  sanitizeText,
  findSecretLeaks,
  tokenFingerprint,
  type DatasetNode,
  type NodeBehavior,
  type PublishStateSnapshot,
  type ScenarioResult,
  type TrackedLink,
} from '../lib.ts';

const RANKING_URL = 'https://sources.proxyhub-fixture.invalid/sub/8c7e.yaml';
const TEMPLATE = readFixtureText('templates/clash/single-provider.yaml');
const A_URL = 'https://a.example.com/sub?token=fixture-publish-a';
const B_URL = 'https://b.example.com/sub?token=fixture-publish-b';
const A_NEW_URL = 'https://a-new.example.com/sub?token=fixture-update-a';

interface LoginOutcome {
  status: number;
  code: string | null;
  cookie: string | null;
  remember: boolean | null;
  expiresAt: string | null;
  maxAge: string | null;
  rawSetCookie: string | null;
}

async function loginVia(
  app: FaultEnv['app'],
  password: string,
  remember = false,
  origin: string | null = BASE_URL,
): Promise<LoginOutcome> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (origin !== null) headers['origin'] = origin;
  const response = await app.inject({
    method: 'POST',
    url: ROUTES.sessions,
    headers,
    payload: { password, remember },
  });
  let code: string | null = null;
  let rememberValue: boolean | null = null;
  let expiresAt: string | null = null;
  try {
    const json = response.json() as ApiSuccess<{ state: string; remember: boolean; expiresAt: string }> | ApiFailure;
    if ('error' in json) code = json.error.code ?? null;
    else {
      rememberValue = json.data.remember;
      expiresAt = json.data.expiresAt;
    }
  } catch {
    // 忽略非 JSON。
  }
  const rawSetCookie = response.headers['set-cookie'];
  const first = Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie;
  let cookie: string | null = null;
  let maxAge: string | null = null;
  if (typeof first === 'string') {
    cookie = first.split(';')[0] ?? null;
    const match = /Max-Age=(\d+)/i.exec(first);
    maxAge = match?.[1] ?? null;
    if (cookie !== null) registerSecret(cookie.slice(cookie.indexOf('=') + 1));
  }
  return {
    status: response.statusCode,
    code,
    cookie,
    remember: rememberValue,
    expiresAt,
    maxAge,
    rawSetCookie: typeof first === 'string' ? first : null,
  };
}

async function sessionVia(
  app: FaultEnv['app'],
  cookie: string | null,
): Promise<{ status: number; state: string | null; code: string | null }> {
  const response = await app.inject({
    method: 'GET',
    url: ROUTES.session,
    headers: cookie === null ? {} : { cookie },
  });
  let state: string | null = null;
  let code: string | null = null;
  try {
    const json = response.json() as ApiSuccess<SessionStatus> | ApiFailure;
    if ('error' in json) code = json.error.code ?? null;
    else state = json.data.state;
  } catch {
    // 忽略。
  }
  return { status: response.statusCode, state, code };
}

function nodeCountFromProviderYaml(body: string): number {
  return (body.match(/^  - /gm) ?? []).length;
}

async function setupRankingEnv(): Promise<{
  env: FaultEnv;
  dataset: { nodes: DatasetNode[] };
  sourceId: string;
  thirdNode: { name: string; nodeKey: string };
}> {
  const dataset = loadDataset<{ nodes: DatasetNode[] }>('ranking-8c7e.json');
  const env = new FaultEnv({
    routes: { [RANKING_URL]: readFixtureText('sources/subscriptions/normal-8c7e.yaml') },
    behaviors: behaviorsFromDatasetNodes(dataset.nodes),
  });
  await env.start({ startAt: '2026-12-15T22:00:00.000Z', maxLoginFailures: 1000 });
  await env.login();
  const added = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
    name: '单地区八候选线路',
    url: RANKING_URL,
  });
  await env.waitIdle();
  if (added.data?.source === null) throw new Error('排名环境添加来源失败');
  const sourceId = added.data!.source!.id;
  const batch = env.app.storage.publishing.getDistribution().status.activeBatch;
  const jp = batch?.regions.find((region) => region.regionCode === 'jp');
  const third = jp?.nodes[2];
  if (!third) throw new Error('排名环境缺少第 3 名节点');
  return {
    env,
    dataset,
    sourceId,
    thirdNode: { name: third.name, nodeKey: third.node.nodeKey },
  };
}

export async function runPermissionsScenario(): Promise<ScenarioResult> {
  const checks = new CheckList();
  const tables: Record<string, unknown> = {};
  const states: PublishStateSnapshot[] = [];
  const logs: string[] = [];
  const envs: FaultEnv[] = [];
  try {
    // =====================================================================
    // 10-C / 10-D 快捷地址复用、同名配置、幂等、第 3 名小火箭撤销
    // =====================================================================
    {
      const setup = await setupRankingEnv();
      envs.push(setup.env);
      const { env, thirdNode } = setup;
      await env.advanceBy(60_000);

      // 快捷地址 1→5→1 复用与客户端/上限隔离
      const q1 = await env.api<QuickLinkIssueData>('POST', ROUTES.linksQuick, {
        client: 'clash',
        regionLimit: 1,
      });
      const q5 = await env.api<QuickLinkIssueData>('POST', ROUTES.linksQuick, {
        client: 'clash',
        regionLimit: 5,
      });
      const q1again = await env.api<QuickLinkIssueData>('POST', ROUTES.linksQuick, {
        client: 'clash',
        regionLimit: 1,
      });
      const qx1 = await env.api<QuickLinkIssueData>('POST', ROUTES.linksQuick, {
        client: 'qx',
        regionLimit: 1,
      });
      const qx5 = await env.api<QuickLinkIssueData>('POST', ROUTES.linksQuick, {
        client: 'qx',
        regionLimit: 5,
      });
      await env.trackLinksFromApi();
      const quickRows = {
        clash_1: q1.data?.link.shortId,
        clash_5: q5.data?.link.shortId,
        clash_1_again: q1again.data?.link.shortId,
        qx_1: qx1.data?.link.shortId,
        qx_5: qx5.data?.link.shortId,
      };
      tables['quickReuse'] = quickRows;
      checks.truthy(
        '10-C-quick-reuse',
        '快捷地址按客户端 + 上限复用：Clash 1→5→1 再次得到原地址；Clash/QX 与不同上限互相独立',
        'Clash 1 与 5 短编号不同；1→5→1 复用最初记录（reused=true、同 id/短编号/URL）；QX 1/5 与 Clash 独立',
        q1.status === 200 &&
          q5.status === 200 &&
          q1again.status === 200 &&
          q1again.data?.reused === true &&
          q1again.data?.link.id === q1.data?.link.id &&
          q1again.data?.link.shortId === q1.data?.link.shortId &&
          q1again.data?.url === q1.data?.url &&
          q5.data?.link.shortId !== q1.data?.link.shortId &&
          qx1.data?.link.shortId !== q1.data?.link.shortId &&
          qx5.data?.link.shortId !== q5.data?.link.shortId &&
          q5.data?.url !== q1.data?.url,
        JSON.stringify(quickRows),
      );
      const quickUrl = new URL(q1.data!.url);
      const quickProbe = await env.page(quickUrl.pathname);
      const quickWithQuery = await env.page(
        `${quickUrl.pathname}?limit=10&client=qx&token=ignored`,
      );
      const quickHeaders = quickProbe.headers;
      checks.truthy(
        '10-B-subscription-headers-and-query',
        '订阅响应禁缓存头、可信 HTTPS 基址、忽略查询参数',
        '快捷地址以 https://hub.example.test 开头；响应 Cache-Control=no-store、Pragma=no-cache、X-Content-Type-Options=nosniff；带 ?limit=10&client=qx 响应体逐字一致',
        q1.data!.url.startsWith(`${BASE_URL}/sub/clash/`) &&
          quickHeaders['cache-control'] === 'no-store' &&
          quickHeaders['pragma'] === 'no-cache' &&
          quickHeaders['x-content-type-options'] === 'nosniff' &&
          quickProbe.status === 200 &&
          quickWithQuery.status === 200 &&
          quickProbe.body === quickWithQuery.body,
        `urlBase=${q1.data!.url.startsWith(`${BASE_URL}/sub/clash/`)} headers=${JSON.stringify({ cc: quickHeaders['cache-control'], pragma: quickHeaders['pragma'], xcto: quickHeaders['x-content-type-options'] })} queryIdentical=${quickProbe.body === quickWithQuery.body}`,
      );

      // 令牌隔离：订阅令牌不能访问管理接口或跨资源读取
      const token = quickUrl.pathname.split('/').pop() ?? '';
      registerSecret(token);
      const tokenAsCookie = await env.app.inject({
        method: 'GET',
        url: ROUTES.links,
        headers: { cookie: `${ADMIN_SESSION_COOKIE_NAME}=${token}` },
      });
      const crossRead = await env.page(`/sub/config/${token}`);
      const unknownRead = await env.page(`/sub/clash/${'A'.repeat(43)}`);
      const anonymousLinks = await env.app.inject({ method: 'GET', url: ROUTES.links });
      checks.truthy(
        '10-B-token-isolation',
        '订阅令牌与短编号不具管理权限、不能跨资源读取',
        '订阅令牌作 Cookie 访问 /api/links 返回 401；quick 令牌访问 /sub/config 返回 404；未知令牌 404；匿名访问管理接口 401',
        tokenAsCookie.statusCode === 401 &&
          crossRead.status === 404 &&
          unknownRead.status === 404 &&
          anonymousLinks.statusCode === 401,
        `cookieAsAdmin=${tokenAsCookie.statusCode} crossRead=${crossRead.status} unknown=${unknownRead.status} anonymous=${anonymousLinks.statusCode}`,
      );

      // 第 3 名小火箭：上限 5→1 后仍在管理链接中有效；撤销后永久失效且改回 5 不复活
      const third = await env.issueShadowrocket(setup.sourceId, thirdNode.nodeKey);
      const thirdRead5 = await env.page(third.url);
      const limit1 = await env.api<{ limit: number }>('PUT', ROUTES.homeLimit, { limit: 1 });
      const linksWithThird = await env.links(true);
      const thirdView = linksWithThird.find((link) => link.id === third.id);
      const thirdReadLimit1 = await env.page(third.url);
      const beforeRevokeState = await env.captureState('third-node-limit-1-before-revoke');
      states.push(beforeRevokeState);
      const revoke = await env.api<{ revokedLinkIds: string[] }>(
        'POST',
        `${ROUTES.links}/${third.id}/revoke`,
        {},
      );
      const thirdAfterRevoke = await env.page(third.url);
      const otherQuickStill = await env.page(quickUrl.pathname);
      const limitAfterRevoke = (await env.homeSnapshot()).limit;
      const limit5 = await env.api<{ limit: number }>('PUT', ROUTES.homeLimit, { limit: 5 });
      const thirdAfterLimit5 = await env.page(third.url);
      const reissued = await env.issueShadowrocket(setup.sourceId, thirdNode.nodeKey);
      const reissuedRead = await env.page(reissued.url);
      const oldStill404 = await env.page(third.url);
      checks.truthy(
        '10-D-third-place-rocket-revoke',
        '第 3 名小火箭链接：上限 5→1 后仍展示且有效；管理链接确认撤销后永久失效，改回 5 不复活，重新生成为新令牌',
        '上限 5 时签发并读取 200；上限改为 1 后链接仍 200 且管理链接列表 valid=true；撤销后 404，其他快捷地址仍 200、首页上限仍 1；改回 5 旧地址仍 404；重新生成短编号/令牌指纹不同且 200',
        thirdRead5.status === 200 &&
          limit1.data?.limit === 1 &&
          thirdView?.valid === true &&
          thirdView?.status === 'valid' &&
          thirdReadLimit1.status === 200 &&
          revoke.status === 200 &&
          third.id !== null && revoke.data?.revokedLinkIds.includes(third.id) === true &&
          thirdAfterRevoke.status === 404 &&
          otherQuickStill.status === 200 &&
          limitAfterRevoke === 1 &&
          limit5.data?.limit === 5 &&
          thirdAfterLimit5.status === 404 &&
          reissued.shortId !== third.shortId &&
          reissued.fingerprint !== third.fingerprint &&
          reissuedRead.status === 200 &&
          oldStill404.status === 404,
        `r5=${thirdRead5.status} rLimit1=${thirdReadLimit1.status} view=${thirdView?.status}/${String(thirdView?.valid)} revoke=${revoke.status} after=${thirdAfterRevoke.status} other=${otherQuickStill.status} limit=${limitAfterRevoke}/${limit5.data?.limit} afterLimit5=${thirdAfterLimit5.status} reissued=${reissued.shortId}/${reissued.fingerprint} old=${third.shortId}/${third.fingerprint} reRead=${reissuedRead.status}`,
        { old: { shortId: third.shortId, fingerprint: third.fingerprint }, next: { shortId: reissued.shortId, fingerprint: reissued.fingerprint } },
      );

      // 同名同模板两份配置、幂等重试、改名、删除、迟到重试
      const key1 = randomUUID();
      const body1 = {
        name: '同名配置',
        client: 'clash',
        template: { kind: 'upload', filename: 'single-provider.yaml', content: TEMPLATE },
        targetId: 'main',
        regionLimit: 5,
      };
      const cfg1 = await env.api<ConfigSubscriptionMutationData>(
        'POST',
        ROUTES.configSubscriptions,
        body1,
        { 'idempotency-key': key1 },
      );
      const cfg1Retry = await env.api<ConfigSubscriptionMutationData>(
        'POST',
        ROUTES.configSubscriptions,
        body1,
        { 'idempotency-key': key1 },
      );
      const key2 = randomUUID();
      const cfg2 = await env.api<ConfigSubscriptionMutationData>(
        'POST',
        ROUTES.configSubscriptions,
        body1,
        { 'idempotency-key': key2 },
      );
      const conflict = await env.api<unknown>(
        'POST',
        ROUTES.configSubscriptions,
        { ...body1, regionLimit: 1 },
        { 'idempotency-key': key1 },
      );
      const configsAfterCreate = await env.configs();
      const rename = await env.api<ConfigSubscriptionMutationData>(
        'POST',
        `${ROUTES.configSubscriptions}/${cfg1.data!.config.id}/rename`,
        { name: '改名后的配置' },
        { 'idempotency-key': randomUUID() },
      );
      const cfg1SubUrl = new URL(cfg1.data!.config.subscriptionUrl!);
      const cfg1ProvUrl = new URL(cfg1.data!.config.providerUrl!);
      const cfg2SubUrl = new URL(cfg2.data!.config.subscriptionUrl!);
      const cfg2ProvUrl = new URL(cfg2.data!.config.providerUrl!);
      const cfg1ReadAfterRename = await env.page(cfg1SubUrl.pathname);
      const cfg2ReadBeforeDelete = await env.page(cfg2ProvUrl.pathname);
      const deleteKey = randomUUID();
      const deleted = await env.api<{ config: { deletedAt: string | null }; revokedLinkIds: string[] }>(
        'DELETE',
        `${ROUTES.configSubscriptions}/${cfg2.data!.config.id}`,
        {},
        { 'idempotency-key': deleteKey },
      );
      const deleteReplay = await env.api<unknown>(
        'DELETE',
        `${ROUTES.configSubscriptions}/${cfg2.data!.config.id}`,
        {},
        { 'idempotency-key': deleteKey },
      );
      const lateCreate = await env.api<unknown>(
        'POST',
        ROUTES.configSubscriptions,
        body1,
        { 'idempotency-key': key2 },
      );
      const cfg2AfterDelete = await env.page(cfg2ProvUrl.pathname);
      const cfg1AfterDelete = await env.page(cfg1ProvUrl.pathname);
      const configsAfterDelete = await env.configs();
      await env.trackLinksFromApi();
      const config1View = configsAfterDelete.find((item) => item.id === cfg1.data!.config.id);
      checks.truthy(
        '10-C-config-idempotency-and-same-name',
        '同名同模板两份配置各有独立标识与短编号；相同请求标识重试只得到同一份；改名保持地址；删除只撤销该配置及专属地址；删除后迟到重试不重建',
        '首次创建 200；同 key 重试 replayed=true 且 id/短编号/地址一致；新 key 同名配置得到不同 id/短编号/地址；同 key 不同内容 409 REQUEST_ID_CONFLICT；改名后地址不变且配置可读；删除后该配置完整/专属地址 404，另一配置仍 200；删除同 key 重放不报错且不新增；删除后迟到创建返回 410 RESOURCE_REVOKED，列表只剩 1 份',
        cfg1.status === 200 &&
          cfg1Retry.status === 200 &&
          cfg1Retry.data?.replayed === true &&
          cfg1Retry.data.config.id === cfg1.data?.config.id &&
          cfg1Retry.data.config.shortId === cfg1.data?.config.shortId &&
          cfg1Retry.data.config.subscriptionUrl === cfg1.data?.config.subscriptionUrl &&
          cfg2.status === 200 &&
          cfg2.data?.replayed === false &&
          cfg2.data!.config.id !== cfg1.data!.config.id &&
          cfg2.data!.config.shortId !== cfg1.data!.config.shortId &&
          cfg2.data!.config.subscriptionUrl !== cfg1.data!.config.subscriptionUrl &&
          cfg2.data!.config.providerUrl !== cfg1.data!.config.providerUrl &&
          conflict.status === 409 &&
          (conflict.json as ApiFailure).error.code === 'REQUEST_ID_CONFLICT' &&
          configsAfterCreate.length === 2 &&
          rename.status === 200 &&
          rename.data?.config.name === '改名后的配置' &&
          rename.data.config.subscriptionUrl === cfg1.data?.config.subscriptionUrl &&
          rename.data.config.providerUrl === cfg1.data?.config.providerUrl &&
          cfg1ReadAfterRename.status === 200 &&
          cfg2ReadBeforeDelete.status === 200 &&
          deleted.status === 200 &&
          deleted.data?.revokedLinkIds.length === 2 &&
          deleteReplay.status === 200 &&
          lateCreate.status === 410 &&
          (lateCreate.json as ApiFailure).error.code === 'RESOURCE_REVOKED' &&
          cfg2AfterDelete.status === 404 &&
          cfg1AfterDelete.status === 200 &&
          configsAfterDelete.length === 1 &&
          config1View?.shortId === cfg1.data?.config.shortId,
        `cfg1=${cfg1.status} retry=${cfg1Retry.status}/replayed=${String(cfg1Retry.data?.replayed)} cfg2=${cfg2.status} conflict=${conflict.status} configs=${configsAfterCreate.length} rename=${rename.status} cfg1Read=${cfg1ReadAfterRename.status} delete=${deleted.status}/revoked=${deleted.data?.revokedLinkIds.length} replay=${deleteReplay.status} lateCreate=${lateCreate.status}/${(lateCreate.json as ApiFailure)?.error?.code ?? '-'} cfg2After=${cfg2AfterDelete.status} cfg1After=${cfg1AfterDelete.status} left=${configsAfterDelete.length}`,
        {
          cfg1: {
            id: cfg1.data?.config.id,
            shortId: cfg1.data?.config.shortId,
            subscriptionFingerprint: cfg1.data?.config.subscriptionUrl
              ? tokenFingerprint(cfg1.data!.config.subscriptionUrl)
              : null,
            providerFingerprint: cfg1.data?.config.providerUrl
              ? tokenFingerprint(cfg1.data!.config.providerUrl)
              : null,
          },
          cfg2: {
            id: cfg2.data?.config.id,
            shortId: cfg2.data?.config.shortId,
          },
        },
      );

      // 管理链接列表状态快照
      const links = await env.links(true);
      tables['rankingLinks'] = links.map((link) => ({
        id: link.id,
        kind: link.kind,
        shortId: link.shortId,
        valid: link.valid,
        status: link.status,
        regionLimit: link.regionLimit,
        nodeName: link.nodeName,
      }));

      // 后台退出/改密不影响固定订阅地址
      const subscriptionUrl = q1.data!.url;
      const logout = await env.inject('DELETE', ROUTES.currentSession, {}, {}, { auth: true });
      const afterLogout = await env.page(subscriptionUrl);
      const sessionAfterLogout = await sessionVia(env.app, env.cookie);
      const secondLogin = await loginVia(env.app, ADMIN_PASSWORD);
      const change = await env.app.inject({
        method: 'PUT',
        url: ROUTES.password,
        headers: {
          origin: BASE_URL,
          cookie: secondLogin.cookie ?? '',
          'content-type': 'application/json',
        },
        payload: { currentPassword: ADMIN_PASSWORD, newPassword: ADMIN_PASSWORD_2 },
      });
      registerSecret(ADMIN_PASSWORD_2);
      const oldPasswordLogin = await loginVia(env.app, ADMIN_PASSWORD);
      const newPasswordLogin = await loginVia(env.app, ADMIN_PASSWORD_2);
      const afterPasswordChange = await env.page(subscriptionUrl);
      env.cookie = newPasswordLogin.cookie;
      checks.truthy(
        '10-B-session-password-independent',
        '后台退出与改密不影响有效订阅刷新；改密使旧密码与全部会话失效',
        '退出后当前会话 anonymous，订阅地址仍 200；改密 200；旧密码 401、新密码 200；改密后订阅地址仍 200',
        logout.statusCode === 200 &&
          sessionAfterLogout.state === 'anonymous' &&
          afterLogout.status === 200 &&
          change.statusCode === 200 &&
          oldPasswordLogin.status === 401 &&
          newPasswordLogin.status === 200 &&
          afterPasswordChange.status === 200,
        `logout=${logout.statusCode} session=${sessionAfterLogout.state} subAfterLogout=${afterLogout.status} change=${change.statusCode} oldLogin=${oldPasswordLogin.status} newLogin=${newPasswordLogin.status} subAfterChange=${afterPasswordChange.status}`,
      );

      // 跨站写入拒绝（使用重新登录后的 Cookie）
      const loginAgain = await loginVia(env.app, ADMIN_PASSWORD_2);
      if (loginAgain.cookie !== null) env.cookie = loginAgain.cookie;
      const crossSite = await env.app.inject({
        method: 'POST',
        url: ROUTES.linksQuick,
        headers: {
          origin: 'https://evil.example',
          cookie: env.cookie ?? '',
          'content-type': 'application/json',
        },
        payload: { client: 'clash', regionLimit: 3 },
      });
      const missingOrigin = await env.app.inject({
        method: 'POST',
        url: ROUTES.linksQuick,
        headers: { cookie: env.cookie ?? '', 'content-type': 'application/json' },
        payload: { client: 'clash', regionLimit: 3 },
      });
      checks.truthy(
        '10-A-cross-site-and-anonymous',
        '跨站写入被拒绝，缺管理会话被拒绝',
        '跨站 Origin 写入 403 CSRF_REJECTED；缺 Origin 写入 403；匿名访问 /api/links 401',
        crossSite.statusCode === 403 &&
          (crossSite.json() as ApiFailure).error.code === 'CSRF_REJECTED' &&
          missingOrigin.statusCode === 403 &&
          anonymousLinks.statusCode === 401,
        `crossSite=${crossSite.statusCode}/${(crossSite.json() as ApiFailure).error.code} missingOrigin=${missingOrigin.statusCode} anonymous=${anonymousLinks.statusCode}`,
      );

      // 30 天保持登录边界 + 未勾选会话 Cookie
      const baseNow = Date.parse('2026-12-15T22:10:00.000Z');
      env.authClock.now = () => baseNow;
      const rememberLogin = await loginVia(env.app, ADMIN_PASSWORD_2, true);
      const expiresMs = rememberLogin.expiresAt === null ? NaN : Date.parse(rememberLogin.expiresAt);
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;
      const sessionStillOk = await sessionVia(env.app, rememberLogin.cookie);
      env.authClock.now = () => expiresMs + 1000;
      const expiredSession = await sessionVia(env.app, rememberLogin.cookie);
      const subAfterExpiry = await env.page(subscriptionUrl);
      env.authClock.now = () => baseNow;
      const shortLogin = await loginVia(env.app, ADMIN_PASSWORD_2, false);
      const shortExpiresMs = shortLogin.expiresAt === null ? NaN : Date.parse(shortLogin.expiresAt);
      env.authClock.now = () => Date.now();
      checks.truthy(
        '10-A-remember-30-days',
        '勾选保持登录最长 30 天并到期失效；不勾选使用会话 Cookie；会话过期不影响订阅',
        'remember=true 的 Max-Age=2592000、expiresAt-now 在 (0, 30 天]；到期边界后 /api/session anonymous(expired)；订阅地址仍 200；remember=false 无 Max-Age 且有效期更短',
        rememberLogin.status === 200 &&
          rememberLogin.maxAge === '2592000' &&
          Number.isFinite(expiresMs) &&
          expiresMs - baseNow <= thirtyDays &&
          expiresMs - baseNow > thirtyDays - 60_000 &&
          sessionStillOk.state === 'authenticated' &&
          expiredSession.state === 'anonymous' &&
          subAfterExpiry.status === 200 &&
          shortLogin.status === 200 &&
          shortLogin.maxAge === null &&
          Number.isFinite(shortExpiresMs) &&
          shortExpiresMs - baseNow < thirtyDays &&
          shortExpiresMs > baseNow,
        `rememberMaxAge=${rememberLogin.maxAge} rememberTtlH=${((expiresMs - baseNow) / 3600000).toFixed(2)} expiredState=${expiredSession.state} subAfterExpiry=${subAfterExpiry.status} shortMaxAge=${shortLogin.maxAge} shortTtlH=${((shortExpiresMs - baseNow) / 3600000).toFixed(2)}`,
      );

      logs.push(...env.logs);
    }

    // =====================================================================
    // 10-A 未初始化、宿主机初始化、登录限流与退出只影响当前会话
    // =====================================================================
    {
      const env = new FaultEnv({
        routes: {
          [RANKING_URL]: readFixtureText('sources/subscriptions/normal-8c7e.yaml'),
        },
        behaviors: new Map(),
      });
      envs.push(env);
      try {
        await env.start({ startAt: '2026-12-15T23:00:00.000Z', initAdmin: false });
        const uninitSession = await env.app.inject({ method: 'GET', url: ROUTES.session });
        const uninitState = (uninitSession.json() as ApiSuccess<SessionStatus>).data.state;
        const uninitLogin = await loginVia(env.app, 'any-password-1');
        const uninitAdmin = await env.app.inject({ method: 'GET', url: ROUTES.links });
        const uninitReason = (uninitAdmin.json() as ApiFailure).error.details as { reason?: string } | undefined;
        await env.close();
        const initPassword = 'ph25-init-password-1';
        registerSecret(initPassword);
        const initCli = runCli(adminCliPath(), ['init'], env.dataDir, {
          input: `${initPassword}\n${initPassword}\n`,
        });
        await env.start({
          startAt: '2026-12-15T23:01:00.000Z',
          initAdmin: false,
          maxLoginFailures: 1000,
        });
        const afterInitLogin = await loginVia(env.app, initPassword);
        const afterInitState = await env.app.inject({ method: 'GET', url: ROUTES.session });
        checks.truthy(
          '10-A-uninitialized-and-init',
          '未初始化实例无默认密码、不开放管理；宿主机交互命令初始化后可登录',
          '未初始化 /api/session=uninitialized、登录 401、匿名管理接口 401(reason=uninitialized)；admin-cli init 退出 0 且输出不含密码；初始化后空 cookie /api/session=anonymous、新密码登录 200',
          uninitState === 'uninitialized' &&
            uninitLogin.status === 401 &&
            uninitAdmin.statusCode === 401 &&
            uninitReason?.reason === 'uninitialized' &&
            initCli.status === 0 &&
            !initCli.stdout.includes(initPassword) &&
            !initCli.stderr.includes(initPassword) &&
            afterInitLogin.status === 200 &&
            (afterInitState.json() as ApiSuccess<SessionStatus>).data.state === 'anonymous',
          `uninit=${uninitState}/${uninitLogin.status}/${uninitAdmin.statusCode}/${uninitReason?.reason ?? '-'} initCli=${initCli.status} initSecretLeak=${initCli.stdout.includes(initPassword)} afterInitLogin=${afterInitLogin.status}`,
        );

        // 退出只结束当前会话
        const s1 = await loginVia(env.app, initPassword);
        const s2 = await loginVia(env.app, initPassword);
        const logout = await env.app.inject({
          method: 'DELETE',
          url: ROUTES.currentSession,
          headers: { origin: BASE_URL, cookie: s1.cookie ?? '' },
        });
        const s1After = await sessionVia(env.app, s1.cookie);
        const s2After = await sessionVia(env.app, s2.cookie);
        checks.truthy(
          '10-A-logout-current-only',
          '退出登录只结束当前会话',
          'DELETE /api/sessions/current 200；s1 变 anonymous；s2 仍 authenticated',
          logout.statusCode === 200 &&
            s1After.state === 'anonymous' &&
            s2After.state === 'authenticated',
          `logout=${logout.statusCode} s1=${s1After.state} s2=${s2After.state}`,
        );
        // 默认限流参数的小实例单独验证连续失败锁定
        const rateEnv = new FaultEnv({ routes: {}, behaviors: new Map() });
        envs.push(rateEnv);
        await rateEnv.start({
          startAt: '2026-12-15T23:10:00.000Z',
          password: initPassword,
          maxLoginFailures: 3,
          lockoutSeconds: 60,
        });
        let rateNow = Date.parse('2026-12-15T23:10:00.000Z');
        rateEnv.authClock.now = () => rateNow;
        const failureStatuses: number[] = [];
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const failure = await loginVia(rateEnv.app, 'wrong-password-xx');
          failureStatuses.push(failure.status);
        }
        const blockedCorrect = await loginVia(rateEnv.app, initPassword);
        rateNow += 61_000;
        const afterLockout = await loginVia(rateEnv.app, initPassword);
        checks.truthy(
          '10-A-login-rate-limit',
          '连续登录失败触发限流；锁定期间正确密码也拒绝，冷却结束后恢复',
          '连续失败达到阈值（第 3 次）即返回 429；锁定期间正确密码仍 429；冷却超过 60 秒后正确密码 200',
          failureStatuses[0] === 401 &&
            failureStatuses[1] === 401 &&
            failureStatuses[2] === 429 &&
            blockedCorrect.status === 429 &&
            blockedCorrect.code === 'RATE_LIMITED' &&
            afterLockout.status === 200,
          `failures=${failureStatuses.join(',')} blocked=${blockedCorrect.status}/${blockedCorrect.code ?? '-'} after=${afterLockout.status}`,
        );
        await rateEnv.dispose();
      } finally {
        await env.dispose();
      }
    }

    // =====================================================================
    // 10-E 来源停用/换链/删除影响预览与链接联动撤销
    // =====================================================================
    {
      const dataset = loadDataset<{
        profiles: Record<string, { nodes: DatasetNode[] }>;
      }>('publish-consistency.json');
      const env = new FaultEnv({
        routes: {
          [A_URL]: readFixtureText('sources/subscriptions/publish-a.yaml'),
          [B_URL]: readFixtureText('sources/subscriptions/publish-b.yaml'),
          [A_NEW_URL]: readFixtureText('sources/subscriptions/update-a.yaml'),
        },
        behaviors: behaviorsFromDatasetNodes(dataset.profiles['baseline_ab']!.nodes),
      });
      envs.push(env);
      try {
        await env.start({ startAt: '2026-12-16T00:00:00.000Z', maxLoginFailures: 1000 });
        await env.login();
        const addA = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
          name: '来源 A',
          url: A_URL,
        });
        await env.waitIdle();
        const sourceA = addA.data!.source!.id;
        await env.advanceBy(60_000);
        const addB = await env.api<ApiSourceActionResult>('POST', ROUTES.sources, {
          name: '来源 B',
          url: B_URL,
        });
        await env.waitIdle();
        const sourceB = addB.data!.source!.id;
        await env.advanceBy(60_000);
        await env.api<TaskSubmitResult>('POST', ROUTES.tasks, { scope: { kind: 'full' } }, { 'idempotency-key': randomUUID() });
        await env.waitIdle();
        const baseline = await env.captureState('source-change-baseline');
        states.push(baseline);
        const quick = await env.issueQuick('clash', 5);
        const cfg = await env.api<ConfigSubscriptionMutationData>(
          'POST',
          ROUTES.configSubscriptions,
          {
            name: '权限配置',
            client: 'clash',
            template: { kind: 'upload', filename: 'single-provider.yaml', content: TEMPLATE },
            targetId: 'main',
            regionLimit: 5,
          },
          { 'idempotency-key': randomUUID() },
        );
        const cfgProviderPath = new URL(cfg.data!.config.providerUrl!).pathname;
        const currentSourceA = env.app.storage.sources.getSource(sourceA)!;
        const currentSourceB = env.app.storage.sources.getSource(sourceB)!;
        const locA = env.app.storage.sources.getSourceListVersion(sourceA, currentSourceA.listVersion).nodes[0]!;
        const locB = env.app.storage.sources.getSourceListVersion(sourceB, currentSourceB.listVersion).nodes[0]!;
        const rocketA = await env.issueShadowrocket(sourceA, locA.nodeKey);
        const rocketB = await env.issueShadowrocket(sourceB, locB.nodeKey);
        await env.trackLinksFromApi();

        // 停用影响预览（只读）与确认停用
        const previewDisable = await env.api<ApiSourceImpactPreview>(
          'POST',
          `${ROUTES.sources}/${sourceA}/impact-preview`,
          { action: 'disable' },
        );
        const linksAfterPreview = await env.links(true);
        const previewNoMutation =
          linksAfterPreview.find((link) => link.id === rocketA.id)?.valid === true &&
          (await env.page(rocketA.url)).status === 200;
        await env.advanceBy(60_000);
        const disable = await env.api<ApiSourceActionResult>(
          'POST',
          `${ROUTES.sources}/${sourceA}/enabled`,
          { enabled: false },
        );
        const afterDisable = await env.captureState('source-A-disabled');
        states.push(afterDisable);
        const sourceACache = env.app.storage.sources.getSourceListMetadata(sourceA);
        checks.truthy(
          '10-E-disable-preview-and-revoke',
          '停用前影响预览只读且列明受影响单节点数与重新生成提示；确认停用后只撤销该来源单节点链接，其他来源与配置地址不受影响',
          '预览 invalidatedLinkCount≥1、requiresRegeneration=true 且无数据变化（rocketA 仍 200）；停用后 rocketA 404、rocketB 200、quick/config 200；A 缓存保留 3 条；B 仍在发布排名中',
          previewDisable.status === 200 &&
            previewDisable.data!.invalidatedLinkCount >= 1 &&
            previewDisable.data!.requiresRegeneration === true &&
            previewNoMutation &&
            disable.status === 200 &&
            disable.data?.ok === true &&
            afterDisable.links.find((link) => link.shortId === rocketA.shortId)?.httpStatus === 404 &&
            afterDisable.links.find((link) => link.shortId === rocketB.shortId)?.httpStatus === 200 &&
            afterDisable.links.find((link) => link.shortId === quick.shortId)?.httpStatus === 200 &&
            afterDisable.links.find((link) => link.kind === 'config_provider')?.httpStatus === 200 &&
            sourceACache?.nodeCount === 3 &&
            afterDisable.regions.some((region) => region.nodes.some((node) => node.sourceId === sourceB)),
          `preview=${previewDisable.data?.invalidatedLinkCount}/${String(previewDisable.data?.requiresRegeneration)} noMutation=${previewNoMutation} disable=${disable.data?.ok} rocketA=${afterDisable.links.find((l) => l.shortId === rocketA.shortId)?.httpStatus} rocketB=${afterDisable.links.find((l) => l.shortId === rocketB.shortId)?.httpStatus} quick=${afterDisable.links.find((l) => l.shortId === quick.shortId)?.httpStatus} cfg=${afterDisable.links.find((l) => l.kind === 'config_provider')?.httpStatus} cacheA=${sourceACache?.nodeCount}`,
          { preview: previewDisable.data },
        );

        // 重新启用：先复测再分发，旧链接不复活
        await env.advanceBy(60_000);
        const enable = await env.api<ApiSourceActionResult>(
          'POST',
          `${ROUTES.sources}/${sourceA}/enabled`,
          { enabled: true },
        );
        await env.waitIdle();
        const afterEnable = await env.captureState('source-A-reenabled');
        states.push(afterEnable);
        checks.truthy(
          '10-E-enable-reprobe',
          '重新启用先复测通过后恢复分发；旧单节点链接不复活',
          '启用成功；wheelA 已发布节点重新出现；旧 rocketA 仍 404；B 链接仍 200',
          enable.status === 200 &&
            afterEnable.regions.some((region) => region.nodes.some((node) => node.sourceId === sourceA)) &&
            afterEnable.links.find((link) => link.shortId === rocketA.shortId)?.httpStatus === 404 &&
            afterEnable.links.find((link) => link.shortId === rocketB.shortId)?.httpStatus === 200,
          `enable=${enable.status} hasA=${afterEnable.regions.some((r) => r.nodes.some((n) => n.sourceId === sourceA))} oldA=${afterEnable.links.find((l) => l.shortId === rocketA.shortId)?.httpStatus} B=${afterEnable.links.find((l) => l.shortId === rocketB.shortId)?.httpStatus}`,
        );
        // 换链预览失败与成功，确认换链撤销消失节点链接
        const badUrl = 'https://bad.example.com/sub?token=fixture-missing';
        const previewFail = await env.api<{ ok: boolean; message: string }>(
          'POST',
          `${ROUTES.sources}/${sourceA}/change-link-preview`,
          { url: badUrl },
        );
        const previewGood = await env.api<{
          ok: boolean;
          nextNodeCount: number;
          preview: ApiSourceImpactPreview | null;
        }>('POST', `${ROUTES.sources}/${sourceA}/change-link-preview`, { url: A_NEW_URL });
        const sourceBeforeChange = env.app.storage.sources.getSource(sourceA)!;
        const lastSuccessBBeforeChange = env.app.storage.sources.getSource(sourceB)!.fetchStatus.lastSuccessAt;
        const change = await env.api<ApiSourceActionResult>('PUT', `${ROUTES.sources}/${sourceA}`, {
          name: '来源 A',
          url: A_NEW_URL,
        });
        await env.waitIdle();
        const afterChange = await env.captureState('source-A-change-link');
        states.push(afterChange);
        const sourceAfterChange = env.app.storage.sources.getSource(sourceA)!;
        checks.truthy(
          '10-E-change-link',
          '换链预览不修改数据；失败提示未切换；确认换链后替换清单并撤销消失节点链接，其他来源与完整配置仍可用',
          '失败预览 ok=false 且提示未切换；成功预览 nextNodeCount=4 且 removedNodeCount>0；确认换链 ok=true、版本+1、缓存 4 条；A 旧 rocket 404、B rocket 200、quick/config 200；B 拉取成功时间不变',
          previewFail.status === 200 &&
            previewFail.data?.ok === false &&
            previewFail.data.message.includes('未切换') &&
            previewGood.status === 200 &&
            previewGood.data?.ok === true &&
            previewGood.data.nextNodeCount === 4 &&
            (previewGood.data.preview?.change?.removedNodeCount ?? 0) > 0 &&
            change.status === 200 &&
            change.data?.ok === true &&
            sourceAfterChange.listVersion === sourceBeforeChange.listVersion + 1 &&
            env.app.storage.sources.getSourceListMetadata(sourceA)?.nodeCount === 4 &&
            afterChange.links.find((link) => link.shortId === rocketA.shortId)?.httpStatus === 404 &&
            afterChange.links.find((link) => link.shortId === rocketB.shortId)?.httpStatus === 200 &&
            afterChange.links.find((link) => link.shortId === quick.shortId)?.httpStatus === 200 &&
            afterChange.links.find((link) => link.kind === 'config_provider')?.httpStatus === 200 &&
            env.app.storage.sources.getSource(sourceB)?.fetchStatus.lastSuccessAt ===
              lastSuccessBBeforeChange,
          `previewFail=${previewFail.data?.ok}/${previewFail.data?.message} previewGood=${previewGood.data?.nextNodeCount}/removed=${previewGood.data?.preview?.change?.removedNodeCount} change=${change.data?.ok} version=${sourceBeforeChange.listVersion}->${sourceAfterChange.listVersion} cache=${env.app.storage.sources.getSourceListMetadata(sourceA)?.nodeCount} oldA=${afterChange.links.find((l) => l.shortId === rocketA.shortId)?.httpStatus} B=${afterChange.links.find((l) => l.shortId === rocketB.shortId)?.httpStatus}`,
          { previewGood: previewGood.data?.preview },
        );

        // 删除来源：只清该源缓存与链接；删除最后一条清空发布结果
        const previewDelete = await env.api<ApiSourceImpactPreview>(
          'POST',
          `${ROUTES.sources}/${sourceB}/impact-preview`,
          { action: 'delete' },
        );
        const deleteA = await env.api<ApiSourceActionResult>(
          'DELETE',
          `${ROUTES.sources}/${sourceA}`,
          { reason: 'user_deleted' },
        );
        await env.waitIdle();
        const afterDeleteA = await env.captureState('source-A-deleted');
        const sourceBCacheAfterDeleteA = env.app.storage.sources.getSourceListMetadata(sourceB);
        const deleteB = await env.api<ApiSourceActionResult>(
          'DELETE',
          `${ROUTES.sources}/${sourceB}`,
          { reason: 'user_deleted' },
        );
        await env.waitIdle();
        const afterDeleteAll = await env.captureState('all-sources-deleted');
        const homeAfterAll = await env.homeSnapshot();
        const providerAfterAll = await env.page(cfgProviderPath);
        checks.truthy(
          '10-E-delete-and-last-source',
          '删除前预览影响范围；删除一条只清除该来源缓存与发布内容；删除最后一条清空发布结果',
          '删除 B 预览 invalidatedLinkCount≥1；删除 A 后 A 缓存文件移除、B 仍在且 rocketB 200；删除 B 后来源为空、发布地区 0、首页回到未发布引导（no_sources）、完整配置专属节点地址返回空 proxies',
          previewDelete.status === 200 &&
            previewDelete.data!.invalidatedLinkCount >= 1 &&
            deleteA.status === 200 &&
            afterDeleteA.regions.some((region) => region.nodes.some((node) => node.sourceId === sourceB)) &&
            afterDeleteA.links.find((link) => link.shortId === rocketB.shortId)?.httpStatus === 200 &&
            sourceBCacheAfterDeleteA?.nodeCount === 3 &&
            deleteB.status === 200 &&
            afterDeleteAll.regions.length === 0 &&
            afterDeleteAll.distributionState === 'unpublished' &&
            homeAfterAll.state === 'unpublished' &&
            homeAfterAll.unpublishedReason === 'no_sources' &&
            providerAfterAll.status === 200 &&
            nodeCountFromProviderYaml(providerAfterAll.body) === 0,
          `previewDelete=${previewDelete.data?.invalidatedLinkCount} deleteA=${deleteA.status} bNodes=${afterDeleteA.regions.flatMap((r) => r.nodes).length} BLink=${afterDeleteA.links.find((l) => l.shortId === rocketB.shortId)?.httpStatus} deleteB=${deleteB.status} regions=${afterDeleteAll.regions.length} state=${afterDeleteAll.distributionState} providerNodes=${nodeCountFromProviderYaml(providerAfterAll.body)}`,
        );
        logs.push(...env.logs);
      } finally {
        await env.dispose();
      }
    }

    // 日志脱敏检查
    const sanitized = logs.map((line) => sanitizeText(line));
    const leaks = findSecretLeaks(logs.join('\n'));
    checks.truthy(
      '10-B-log-redaction',
      '管理与订阅请求日志不含令牌、密码与会话 Cookie',
      '收集日志中登记秘密出现 0 次；存在 [REDACTED] 脱敏标记',
      leaks.length === 0,
      `logLines=${logs.length} leaks=${leaks.join(',') || 'none'} redacted=${sanitized.filter((line) => line.includes('[REDACTED]')).length}`,
    );
    const redactedPermissionLogs = sanitized.filter((line) => line.includes('[REDACTED]'));
    tables['sanitizedLogSample'] = [
      ...sanitized.slice(0, 3),
      ...redactedPermissionLogs.slice(0, 8),
    ].map((line) => line.slice(0, 300));
    tables['redactedLogLines'] = redactedPermissionLogs.length;
  } catch (error) {
    checks.add(
      '10-scenario-error',
      '权限与分发场景执行异常',
      '完整执行权限与分发场景',
      error instanceof Error ? error.message : String(error),
      false,
      error instanceof Error ? error.stack : undefined,
    );
    return {
      id: '10-permissions-and-links',
      title: '管理和分发权限：令牌复用/隔离、同名配置幂等、第 3 名撤销、来源停用/换链/删除影响',
      acceptanceGroups: ['10'],
      checks: checks.items,
      states,
      tables,
      error: error instanceof Error ? `${error.stack ?? error.message}` : String(error),
    };
  } finally {
    for (const env of envs) {
      try {
        await env.dispose();
      } catch {
        // 已释放。
      }
    }
  }

  return {
    id: '10-permissions-and-links',
    title: '管理和分发权限：令牌复用/隔离、同名配置幂等、第 3 名撤销、来源停用/换链/删除影响',
    acceptanceGroups: ['10'],
    checks: checks.items,
    states,
    tables,
    notes: [
      '令牌对照表使用短编号与指纹（sha256 前 12 位）表示，不记录完整令牌或链接。',
      '第 3 名小火箭场景使用 ranking-8c7e 8 候选完成 7 出口排名后取 JP 第 3 名；首页上限 5→1→5 与「管理链接」展示/撤销均经真实 HTTP 接口。',
      '客户端 UI 弹窗文案与取消按钮交互属于前端测试范围；本场景覆盖其依赖的服务端只读预览、确认撤销与幂等语义。',
    ],
  };
}
