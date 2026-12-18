// ProxyHub 首轮联调页面流程（Playwright）：
// 通过真实 HTTPS 反向代理登录页面、添加两份受控订阅、关闭重开查看任务进度、
// 触发全量重新检测并核对首页排名/上限、复制快捷地址、管理链接与小火箭二维码。
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(here, '../../../web/package.json'));
const { chromium } = require('@playwright/test');

const BASE_URL = process.env.E2E_BASE_URL;
const PASSWORD = process.env.E2E_PASSWORD;
const SOURCE_A = {
  name: process.env.E2E_SOURCE_A_NAME || '主线路',
  url: process.env.E2E_SOURCE_A_URL || 'https://sources.mock.test:8443/sub-a.yaml',
};
const SOURCE_B = {
  name: process.env.E2E_SOURCE_B_NAME || '备用线路',
  url: process.env.E2E_SOURCE_B_URL || 'https://sources.mock.test:8443/sub-b.yaml',
};
if (!BASE_URL || !PASSWORD) {
  console.error('缺少 E2E_BASE_URL 或 E2E_PASSWORD');
  process.exit(2);
}
const base = new URL(BASE_URL);
const hostOverrideArgs =
  base.hostname === '127.0.0.1' || base.hostname === 'localhost'
    ? []
    : [`--host-resolver-rules=MAP ${base.hostname} 127.0.0.1`];

const steps = [];
async function step(name, fn) {
  const startedAt = Date.now();
  const value = await fn();
  steps.push({ name, durationMs: Date.now() - startedAt });
  console.log(`[ui] ${name}`);
  return value;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const browser = await chromium.launch({
  headless: true,
  args: ['--no-proxy-server', '--disable-dev-shm-usage', ...hostOverrideArgs],
});
const context = await browser.newContext({
  ignoreHTTPSErrors: true,
  viewport: { width: 1280, height: 900 },
});
await context.addInitScript(() => {
  window.__proxyhubCopied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text) => {
        window.__proxyhubCopied.push(text);
      },
    },
  });
  document.execCommand = () => false;
});
const page = await context.newPage();
page.setDefaultTimeout(20_000);

const result = { steps };
try {
  await step('打开登录页并登录', async () => {
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: '管理员登录' }).waitFor();
    await page.getByLabel('管理密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    await page.getByRole('heading', { name: /优选节点/ }).waitFor();
  });

  await step('从页面添加两份受控订阅', async () => {
    await page.getByRole('button', { name: /^订阅源/ }).click();
    const dialog = page.getByRole('dialog', { name: '订阅源' });
    await dialog.getByText('还没有订阅源，点击右上角添加订阅。').waitFor();
    for (const source of [SOURCE_A, SOURCE_B]) {
      await dialog.getByRole('button', { name: /添加订阅/ }).click();
      const form = page.getByRole('dialog', { name: '添加订阅' });
      await form.getByLabel('订阅名称').fill(source.name);
      await form.getByLabel('订阅链接').fill(source.url);
      await form.getByRole('button', { name: '保存' }).click();
      await dialog.getByText(source.name, { exact: true }).waitFor();
    }
  });

  await step('关闭弹窗重开并等待单源任务完成', async () => {
    const dialog = page.getByRole('dialog', { name: '订阅源' });
    await dialog.getByRole('button', { name: '关闭' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: /^订阅源/ }).click();
    const reopened = page.getByRole('dialog', { name: '订阅源' });
    await reopened.getByText(SOURCE_A.name, { exact: true }).waitFor();
    await reopened.getByText(SOURCE_B.name, { exact: true }).waitFor();
    const completed = reopened.locator('.source-task[data-status="completed"]');
    await completed.first().waitFor({ timeout: 60_000 });
    await page.waitForFunction(
      () => document.querySelectorAll('.source-task[data-status="completed"]').length >= 2,
      undefined,
      { timeout: 60_000 },
    );
    const dialogText = await reopened.innerText();
    assert(dialogText.includes('已同步'), '来源同步状态应显示已同步');
    assert(dialogText.includes('3 个节点'), '主线路应显示 3 个节点');
    assert(dialogText.includes('2 个节点'), '备用线路应显示 2 个节点');
    result.sourceDialog = {
      completedTasks: await completed.count(),
      hasSynced: dialogText.includes('已同步'),
      hasThreeNodes: dialogText.includes('3 个节点'),
      hasTwoNodes: dialogText.includes('2 个节点'),
    };
    await reopened.getByRole('button', { name: '关闭' }).click();
    await reopened.waitFor({ state: 'hidden' });
  });

  await step('触发全量重新检测并等待 5 个节点完成', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: /优选节点/ }).waitFor();
    await page.getByRole('button', { name: '重新检测' }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes('已提交重新检测'),
      undefined,
      { timeout: 10_000 },
    );
    const deadline = Date.now() + 90_000;
    let summaryText = '';
    for (;;) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: /已检测/ }).waitFor();
      summaryText = await page.locator('.summary').innerText();
      if (summaryText.includes('已检测 5 个节点')) break;
      if (Date.now() > deadline) {
        throw new Error(`等待全量检测完成超时，当前摘要：${summaryText}`);
      }
      await page.waitForTimeout(400);
    }
    assert(!(await page.getByRole('status').filter({ hasText: '本轮仅检测' }).count()), '全量检测后不应显示单源范围提示');
    const heading = await page.locator('h1').innerText();
    assert(heading.includes('3'), `默认上限 5 应入选 3 个节点，实际标题：${heading}`);
    result.fullRound = {
      summary: summaryText.replace(/\s+/g, ' ').trim(),
      heading: heading.replace(/\s+/g, ' ').trim(),
    };
  });

  await step('核对地区排名与未入选原因', async () => {
    const jpTable = page.getByRole('table', { name: '日本入选节点' });
    await jpTable.waitFor();
    const rows = await jpTable.locator('tbody tr').allInnerTexts();
    assert(rows.length === 2, `日本应有 2 行，实际 ${rows.length}`);
    assert(rows[0].includes('B 共享'), `日本第 1 名应为 B 共享，实际：${rows[0]}`);
    assert(rows[1].includes('A 大阪'), `日本第 2 名应为 A 大阪，实际：${rows[1]}`);
    assert(!rows.join(' ').includes('A 受限'), '受限节点不应出现在入选表格');
    const sgTable = page.getByRole('table', { name: '新加坡入选节点' });
    const sgRows = await sgTable.locator('tbody tr').allInnerTexts();
    assert(sgRows.length === 1 && sgRows[0].includes('B 新加坡'), '新加坡应入选 B 新加坡');
    result.ranking = {
      jpRows: rows.map((line) => line.replace(/\s+/g, ' ').trim().slice(0, 80)),
      sgRows: sgRows.map((line) => line.replace(/\s+/g, ' ').trim().slice(0, 80)),
    };
  });

  await step('首页上限切换 1 与 10 仅改变入选数', async () => {
    await page.getByRole('button', { name: '每个地区最多 5 个' }).click();
    let menu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
    await menu.getByRole('button', { name: '每个地区 1 个' }).click();
    await page.waitForFunction(
      () => document.querySelector('h1 b')?.textContent?.trim() === '2',
    );
    await page.getByRole('button', { name: '每个地区最多 1 个' }).click();
    menu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
    await menu.getByRole('button', { name: '每个地区 10 个' }).click();
    await page.waitForFunction(
      () => document.querySelector('h1 b')?.textContent?.trim() === '3',
    );
    result.limitSwitch = {
      limit1Heading: '优选节点 2',
      limit10Heading: '优选节点 3',
    };
  });

  await step('复制快捷 Clash 地址并在管理链接中查看', async () => {
    await page.getByRole('button', { name: '复制 Clash Provider' }).click();
    await page.waitForFunction(
      () => (window.__proxyhubCopied?.length ?? 0) >= 1,
      undefined,
      { timeout: 10_000 },
    );
    const copied = await page.evaluate(() => window.__proxyhubCopied ?? []);
    assert(typeof copied[0] === 'string' && copied[0].startsWith(`${BASE_URL}/sub/clash/`), '快捷地址应以可信基址开头');
    await page.getByRole('button', { name: '管理链接' }).click();
    const manage = page.getByRole('dialog', { name: '管理链接' });
    await manage.getByRole('heading', { name: '快捷节点订阅' }).waitFor();
    await manage.locator('.link-row').first().waitFor();
    const manageText = await manage.innerText();
    assert(/短编号 #[2-9A-HJ-NP-Z]{6}/.test(manageText), '管理链接应显示短编号');
    assert(manageText.includes('每地区最多 10 个'), '快捷记录应绑定上限 10');
    result.quickLink = {
      copiedPrefix: `${BASE_URL}/sub/clash/[REDACTED]`,
      hasShortId: true,
      boundLimit: 10,
    };
    await page.keyboard.press('Escape');
    await manage.waitFor({ state: 'hidden' });
  });

  await step('打开小火箭导出并显示二维码', async () => {
    await page.getByRole('button', { name: '将B 共享导入 Shadowrocket' }).click();
    const exportDialog = page.getByRole('dialog', { name: '导出到 Shadowrocket' });
    await exportDialog.getByText(/短编号 #[2-9A-HJ-NP-Z]{6}/).waitFor();
    await exportDialog.getByRole('button', { name: '显示二维码' }).click();
    const qr = exportDialog.getByRole('img', { name: '「B 共享」的导入二维码' });
    await qr.waitFor();
    result.shadowrocket = {
      shortIdShown: true,
      qrVisible: await qr.isVisible(),
    };
    await page.keyboard.press('Escape');
    await exportDialog.waitFor({ state: 'hidden' });
  });

  console.log(JSON.stringify({ ok: true, ...result }));
} catch (error) {
  console.error('[ui] 流程失败：', error instanceof Error ? error.message : error);
  console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), steps }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
