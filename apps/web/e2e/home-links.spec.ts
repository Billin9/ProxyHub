import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'proxyhub-demo';

async function login(page: Page) {
  await page.goto('/?mock=');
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

test.describe('首页链接管理与窄屏弹窗', () => {
  test('毫秒数右对齐；快捷节点订阅可在管理链接中复制、取消撤销与确认撤销', async ({ page }) => {
    await page.addInitScript(() => {
      const state = { calls: [] as string[] };
      (window as unknown as { __copyCalls: string[] }).__copyCalls = state.calls;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            state.calls.push(text);
          },
        },
      });
      document.execCommand = () => false;
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await login(page);

    const latency = page.locator('.region-card').first().locator('td.node-latency').first();
    expect(await latency.evaluate((element) => getComputedStyle(element).textAlign)).toBe('right');

    await page.getByRole('button', { name: '复制 Clash Provider' }).click();
    await expect(page.locator('.feeds .copy-button').first()).toContainText('✓ 已复制');
    const firstCalls = await page.evaluate(
      () => (window as unknown as { __copyCalls: string[] }).__copyCalls,
    );
    expect(firstCalls).toEqual(['https://proxyhub.example/feeds/clash/5']);

    await page.getByRole('button', { name: '管理链接' }).click();
    const dialog = page.getByRole('dialog', { name: '管理链接' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { name: '快捷节点订阅' })).toBeVisible();
    await expect(dialog.getByText(/短编号 #[2-9A-HJ-NP-Z]{6}/)).toBeVisible();
    const revoke = dialog.getByRole('button', { name: /^撤销 #/ });
    await revoke.click();
    const confirmView = page.getByRole('dialog', { name: '撤销链接' });
    await expect(confirmView).toBeVisible();
    await expect(confirmView.getByText('Clash Provider', { exact: true }).first()).toBeVisible();
    await expect(confirmView.getByText('5 个', { exact: true })).toBeVisible();
    const cancel = confirmView.getByRole('button', { name: '取消' });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(dialog.getByRole('heading', { name: '管理链接' })).toBeVisible();
    await expect(dialog.getByText(/短编号 #/)).toBeVisible();
    await revoke.click();
    await page.getByRole('button', { name: '确认撤销' }).click();
    await expect(page.getByText('还没有签发的快捷节点订阅。')).toBeVisible();
    await expect(dialog.getByText(/短编号 #/)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: '管理链接' })).toBeFocused();
  });

  test('390×844 手机首屏保留两个复制按钮与管理链接，320 宽度下二维码与管理链接弹窗不溢出', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page);
    const manage = page.getByRole('button', { name: '管理链接' });
    await expect(manage).toBeVisible();
    const manageBox = await manage.boundingBox();
    expect(manageBox).not.toBeNull();
    if (manageBox) expect(manageBox.y + manageBox.height).toBeLessThanOrEqual(844);
    await expectNoHorizontalOverflow(page);

    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto('/?mock=authenticated');
    await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();
    const rocket = page.getByRole('button', { name: '将东京 01导入 Shadowrocket' });
    await rocket.click();
    const exportDialog = page.getByRole('dialog', { name: '导出到 Shadowrocket' });
    await expect(exportDialog).toBeVisible();
    await expect(exportDialog.getByText(/短编号 #/)).toBeVisible();
    const qrToggle = exportDialog.getByRole('button', { name: '显示二维码' });
    await expect(qrToggle).toBeEnabled();
    await qrToggle.click();
    const qr = exportDialog.getByRole('img', { name: '「东京 01」的导入二维码' });
    await expect(qr).toBeVisible();
    const exportBox = await exportDialog.boundingBox();
    expect(exportBox).not.toBeNull();
    if (exportBox) {
      expect(exportBox.x).toBeGreaterThanOrEqual(0);
      expect(exportBox.x + exportBox.width).toBeLessThanOrEqual(320);
    }
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(exportDialog).toBeHidden();
    await expect(rocket).toBeFocused();

    await page.getByRole('button', { name: '管理链接' }).click();
    const linksDialog = page.getByRole('dialog', { name: '管理链接' });
    await expect(linksDialog).toBeVisible();
    await expect(linksDialog.getByText('东京 01')).toBeVisible();
    await expect(linksDialog.getByText(/来源：常用线路 · 短编号 #/)).toBeVisible();
    const dialogBox = await linksDialog.boundingBox();
    expect(dialogBox).not.toBeNull();
    if (dialogBox) {
      expect(dialogBox.x).toBeGreaterThanOrEqual(0);
      expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(320);
    }
    await expectNoHorizontalOverflow(page);
    await linksDialog.getByRole('button', { name: /^撤销 #/ }).click();
    const confirm = page.getByRole('dialog', { name: '撤销链接' });
    await expect(confirm).toBeVisible();
    const confirmBox = await confirm.boundingBox();
    expect(confirmBox).not.toBeNull();
    if (confirmBox) {
      expect(confirmBox.x).toBeGreaterThanOrEqual(0);
      expect(confirmBox.x + confirmBox.width).toBeLessThanOrEqual(320);
    }
    await expectNoHorizontalOverflow(page);
    await confirm.getByRole('button', { name: '取消' }).click();
    await page.keyboard.press('Escape');
    await expect(linksDialog).toBeHidden();
    await expect(page.getByRole('button', { name: '管理链接' })).toBeFocused();
  });

  test('状态场景在窄屏无横向溢出：沿用旧结果、暂停分发与单源混合', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    for (const scenario of ['carried-over', 'suspended', 'single-source', 'cache-retest']) {
      await page.goto(`/?mock=authenticated,${scenario}`);
      await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    }
  });
});
