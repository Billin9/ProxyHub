import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'proxyhub-demo';

async function login(page: Page, path = '/?mock=') {
  await page.goto(path);
  await page.getByLabel('管理密码').fill(PASSWORD);
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();
}

async function expectNoHorizontalOverflow(page: Page) {
  const metrics = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.viewport);
  expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(metrics.viewport);
}

function columnCount(page: Page) {
  return page.locator('.groups').evaluate((element) => {
    const columns = getComputedStyle(element).gridTemplateColumns;
    return columns.split(' ').filter(Boolean).length;
  });
}

test.describe('响应式布局与可访问交互', () => {
  test('桌面端双列布局，页头保留订阅源和配置订阅入口，不含全局计划或倒计时', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);

    const header = page.locator('header');
    await expect(header.getByRole('button', { name: /订阅源/ })).toBeVisible();
    await expect(header.getByRole('button', { name: /配置订阅/ })).toBeVisible();
    await expect(header).not.toContainText('每天 03:00');
    await expect(header).not.toContainText('上次成功');
    await expect(header).not.toContainText('倒计时');
    await expect(header).not.toContainText('自动更新');

    await expect(page.locator('.groups')).toBeVisible();
    expect(await columnCount(page)).toBe(2);
    const cards = page.locator('.region-card');
    await expect(cards.getByRole('heading')).toHaveText([
      '日本 5 个出口', '新加坡 5 个出口', '美国 4 个出口', '德国 4 个出口',
    ]);
    const flags = cards.locator('img.flag');
    await expect(flags).toHaveCount(4);
    await expect.poll(() => flags.evaluateAll((images) => images.every((image) =>
      image instanceof HTMLImageElement && image.naturalWidth > 0 &&
      new URL(image.src).origin === window.location.origin,
    ))).toBe(true);
    const first = await cards.nth(0).boundingBox();
    const second = await cards.nth(1).boundingBox();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    if (first && second) {
      expect(Math.abs(first.y - second.y)).toBeLessThan(2);
      expect(second.x).toBeGreaterThan(first.x + first.width - 2);
    }

    // 桌面端上限选择器位于「重新检测」左侧
    const actions = page.locator('.page-head .actions');
    await expect(actions.getByRole('button', { name: '每个地区最多 5 个' })).toBeVisible();
    await expect(actions.getByRole('button', { name: '重新检测' })).toBeVisible();
    await expect(page.locator('.feed-heading .limit')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  });

  test('390×844 手机首屏：单列布局，复制按钮与首组 5 个节点完整可见', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page);

    expect(await columnCount(page)).toBe(1);
    const cards = page.locator('.region-card');
    const first = await cards.nth(0).boundingBox();
    const second = await cards.nth(1).boundingBox();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    if (first && second) {
      expect(Math.abs(first.x - second.x)).toBeLessThan(2);
      expect(second.y).toBeGreaterThan(first.y + first.height - 2);
    }

    // 手机端上限选择器放在「全部优选订阅」标题右侧
    await expect(page.locator('.feed-heading .limit')).toBeVisible();
    await expect(page.locator('.page-head .actions .limit')).toHaveCount(0);

    const clashCopy = page.getByRole('button', { name: '复制 Clash Provider' });
    const qxCopy = page.getByRole('button', { name: '复制 QX Server Remote' });
    const clashBox = await clashCopy.boundingBox();
    const qxBox = await qxCopy.boundingBox();
    expect(clashBox).not.toBeNull();
    expect(qxBox).not.toBeNull();
    if (clashBox) expect(clashBox.y + clashBox.height).toBeLessThanOrEqual(844);
    if (qxBox) expect(qxBox.y + qxBox.height).toBeLessThanOrEqual(844);

    const rows = page.getByRole('table', { name: '日本入选节点' }).locator('tbody tr');
    await expect(rows).toHaveCount(5);
    const lastRow = await rows.nth(4).boundingBox();
    expect(lastRow).not.toBeNull();
    if (lastRow) expect(lastRow.y + lastRow.height).toBeLessThanOrEqual(844);
    await expectNoHorizontalOverflow(page);

    const details = page.getByRole('button', { name: '已检测 246 个节点 · 查看明细' });
    await expect(details).toBeInViewport({ ratio: 1 });
    await expect(details).toHaveCSS('border-top-color', 'rgb(37, 91, 229)');
    const refresh = page.getByRole('button', { name: '重新检测' });
    await expect(refresh).toBeInViewport({ ratio: 1 });
    await expect(refresh).toHaveCSS('background-color', 'rgb(37, 91, 229)');
    await page.getByRole('button', { name: '退出登录' }).focus();
    await page.keyboard.press('Tab');
    await expect(details).toBeFocused();
    await page.keyboard.press('Enter');
    const results = page.getByRole('dialog', { name: '订阅源检测概览' });
    await expect(results).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(results).toBeHidden();
    await expect(details).toBeFocused();
  });

  test('320 像素宽：键盘可展开超出上限的节点，导出按钮保持可触控', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await login(page, '/?mock=long-ipv6');

    const card = page.getByRole('article', { name: /日本/ });
    const summary = card.locator('summary');
    const excess = card.getByRole('table', { name: '日本超出地区上限节点', includeHidden: true });
    await expect(summary).toHaveText('超出地区上限 20 个');
    await expect(excess).toBeHidden();

    await card.getByRole('button', { name: '将大阪 05导入 Shadowrocket' }).focus();
    await page.keyboard.press('Tab');
    await expect(summary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(excess).toBeVisible();
    await expect(excess.getByRole('row')).toHaveCount(21);
    const rocket = excess.getByRole('button', { name: '将大阪 06导入 Shadowrocket' });
    await page.keyboard.press('Tab');
    await expect(rocket).toBeFocused();
    expect((await rocket.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await expectNoHorizontalOverflow(page);

    await summary.press('Space');
    await expect(excess).toBeHidden();
  });

  test('320 像素宽：登录页、首页、弹窗与长 IPv6 均无横向溢出，操作按钮保持可达', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto('/?mock=');
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByLabel('管理密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    const overviewTrigger = page.getByRole('button', { name: /已检测 246 个节点/ });
    await overviewTrigger.click();
    const overview = page.getByRole('dialog', { name: '订阅源检测概览' });
    const sourceToggle = overview.getByRole('button', { name: /常用线路.*最终合格 32/ });
    await expect(sourceToggle).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Tab');
    await expect(sourceToggle).toBeFocused();
    await page.keyboard.press('Space');
    await expect(sourceToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(overview.getByText('延迟超过 1000 ms').filter({ visible: true })).toBeVisible();
    expect(await overview.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
      await overview.evaluate((element) => element.clientWidth),
    );
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(overviewTrigger).toBeFocused();

    // 页头入口在 320 宽度下可见且可点击
    const sourceTrigger = page.getByRole('button', { name: /订阅源/ });
    const subsTrigger = page.getByRole('button', { name: /配置订阅/ });
    await expect(sourceTrigger).toBeVisible();
    await expect(subsTrigger).toBeVisible();
    for (const trigger of [sourceTrigger, subsTrigger]) {
      const box = await trigger.boundingBox();
      expect(box).not.toBeNull();
      if (box) {
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(320);
      }
    }

    // 订阅源弹窗适配 320 宽
    await sourceTrigger.click();
    const sourcesDialog = page.getByRole('dialog', { name: '订阅源' });
    await expect(sourcesDialog).toBeVisible();
    const sourcesBox = await sourcesDialog.boundingBox();
    expect(sourcesBox).not.toBeNull();
    if (sourcesBox) {
      expect(sourcesBox.x).toBeGreaterThanOrEqual(0);
      expect(sourcesBox.x + sourcesBox.width).toBeLessThanOrEqual(320);
    }
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(sourcesDialog).toBeHidden();
    await expect(sourceTrigger).toBeFocused();

    // 配置订阅表单与嵌套上限菜单适配 320 宽
    await subsTrigger.click();
    const subsDialog = page.getByRole('dialog', { name: /配置订阅/ });
    await expect(subsDialog.getByRole('heading', { name: '新建配置订阅' })).toBeVisible();
    const subsBox = await subsDialog.boundingBox();
    expect(subsBox).not.toBeNull();
    if (subsBox) {
      expect(subsBox.x).toBeGreaterThanOrEqual(0);
      expect(subsBox.x + subsBox.width).toBeLessThanOrEqual(320);
    }
    await subsDialog.getByRole('button', { name: '每个地区最多 5 个' }).click();
    const menu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    if (menuBox) {
      expect(menuBox.x).toBeGreaterThanOrEqual(0);
      expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(320);
    }
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(subsDialog.getByRole('button', { name: '每个地区最多 5 个' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(subsDialog).toBeHidden();
    await expect(subsTrigger).toBeFocused();

    // 长 IPv6：行高可增加，但延迟与「小火箭」不得被遮住或产生横向滚动
    await page.goto('/?mock=authenticated,long-ipv6');
    await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    const card = page.locator('.region-card').first();
    const cardBox = await card.boundingBox();
    expect(cardBox).not.toBeNull();
    const ipCell = card.locator('tbody tr').first().locator('td.node-ip');
    await expect(ipCell).toContainText('2001:db8:');
    const latency = card.locator('tbody tr').first().locator('td.node-latency');
    const rocket = card.locator('tbody tr').first().getByRole('button', { name: / Shadowrocket/ });
    await expect(latency).toBeVisible();
    await expect(rocket).toBeVisible();
    for (const locator of [latency, rocket]) {
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      if (box && cardBox) {
        expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
        expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);
        expect(box.x + box.width).toBeLessThanOrEqual(320);
      }
    }
    // 长 IPv6 会换行，行高允许增加
    const firstRow = card.locator('tbody tr').first();
    const rowBox = await firstRow.boundingBox();
    expect(rowBox?.height ?? 0).toBeGreaterThan(46);
  });

  test('真实浏览器键盘焦点：弹窗焦点陷阱、Esc 逐层关闭与焦点逐层返回', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await login(page);

    const sourcesTrigger = page.getByRole('button', { name: /订阅源/ });
    await sourcesTrigger.click();
    const sourcesDialog = page.getByRole('dialog', { name: '订阅源' });
    await expect(sourcesDialog).toBeVisible();
    await expect(sourcesDialog.getByRole('button', { name: /添加订阅/ })).toBeFocused();
    const shell = page.locator('[data-testid="app-shell"]');
    await expect(shell).toHaveAttribute('inert', '');

    // Tab 焦点不会离开弹窗（背景 inert）
    for (let index = 0; index < 12; index += 1) {
      await page.keyboard.press('Tab');
      const focusInside = await page.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"]');
        return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
      });
      expect(focusInside).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(sourcesDialog).toBeHidden();
    await expect(sourcesTrigger).toBeFocused();

    const subsTrigger = page.getByRole('button', { name: /配置订阅/ });
    await subsTrigger.click();
    const subsDialog = page.getByRole('dialog', { name: /配置订阅/ });
    await expect(subsDialog.getByRole('heading', { name: '新建配置订阅' })).toBeVisible();
    const limitButton = subsDialog.getByRole('button', { name: '每个地区最多 5 个' });
    await expect(subsDialog.getByLabel('订阅名称')).toBeFocused();
    await limitButton.click();
    const menu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(subsDialog).toBeVisible();
    await expect(limitButton).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(subsDialog).toBeHidden();
    await expect(subsTrigger).toBeFocused();
  });

  test('复制失败重试与可读状态反馈（真实浏览器）', async ({ page }) => {
    await page.addInitScript(() => {
      const state = { fail: true, calls: [] as string[] };
      (window as unknown as { __copyState: typeof state }).__copyState = state;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            state.calls.push(text);
            if (state.fail) throw new Error('剪贴板被拒绝');
          },
        },
      });
      document.execCommand = () => false;
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);

    const clashCopy = page.locator('.feeds .copy-button').first();
    await clashCopy.click();
    await expect(clashCopy).toContainText('复制失败，重试');
    await expect(page.getByRole('alert').filter({ hasText: '复制 Clash Provider：复制失败，请重试' })).toBeVisible();
    await expect(clashCopy).toHaveAccessibleName('复制失败，重试');

    await page.evaluate(() => {
      (window as unknown as { __copyState: { fail: boolean; calls: string[] } }).__copyState.fail = false;
    });
    await page.getByRole('button', { name: '复制失败，重试' }).click();
    await expect(page.locator('.feeds .copy-button').first()).toContainText('✓ 已复制');
    await expect(page.getByRole('status').filter({ hasText: '复制 Clash Provider：已复制' })).toBeVisible();
    const calls = await page.evaluate(
      () => (window as unknown as { __copyState: { calls: string[] } }).__copyState.calls,
    );
    expect(calls).toEqual([
      'https://proxyhub.example/feeds/clash/5',
      'https://proxyhub.example/feeds/clash/5',
    ]);
  });

  test('未初始化、会话到期与限流状态在浏览器中可读', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?mock=uninitialized');
    await expect(page.getByRole('heading', { name: 'ProxyHub 尚未初始化' })).toBeVisible();
    await expect(page.getByLabel('管理密码')).toHaveCount(0);
    await expect(page.getByText('优选节点')).toHaveCount(0);

    await page.goto('/?mock=expired');
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: '登录已过期，请重新登录。' })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.goto('/?mock=rate-limited');
    await page.getByLabel('管理密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    const alert = page.getByRole('alert').filter({ hasText: '登录尝试过于频繁' });
    await expect(alert).toBeVisible();
    await expect(page.getByRole('button', { name: /请稍后重试/ })).toBeDisabled();
    await expectNoHorizontalOverflow(page);
  });
});
