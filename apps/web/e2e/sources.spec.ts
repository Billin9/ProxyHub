import { expect, test, type Page } from '@playwright/test';

async function openSources(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto('/?mock=authenticated');
  await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();
  await page.getByRole('button', { name: /订阅源/ }).click();
  const dialog = page.getByRole('dialog', { name: '订阅源' });
  await expect(dialog.getByText('常用线路')).toBeVisible();
  return dialog;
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

function gridColumnCount(element: Element) {
  return getComputedStyle(element).gridTemplateColumns.split(' ').filter(Boolean).length;
}

test.describe('订阅源弹窗布局与交互', () => {
  test('桌面端：标题旁显示自动更新时间，同一行展示订阅信息、同步状态和操作', async ({ page }) => {
    const dialog = await openSources(page, 1280, 900);
    const title = dialog.getByRole('heading', { name: '订阅源' });
    const schedule = dialog.getByText('每天 03:00 自动更新');
    const addButton = dialog.getByRole('button', { name: /添加订阅/ });
    const titleBox = await title.boundingBox();
    const scheduleBox = await schedule.boundingBox();
    const addBox = await addButton.boundingBox();
    expect(titleBox).not.toBeNull();
    expect(scheduleBox).not.toBeNull();
    expect(addBox).not.toBeNull();
    if (titleBox && scheduleBox && addBox) {
      // 标题旁显示计划，添加订阅在右上角
      expect(Math.abs(titleBox.y + titleBox.height / 2 - (scheduleBox.y + scheduleBox.height / 2))).toBeLessThan(6);
      expect(scheduleBox.x).toBeGreaterThan(titleBox.x + titleBox.width - 1);
      expect(addBox.x).toBeGreaterThan(scheduleBox.x + scheduleBox.width);
      expect(addBox.y).toBeLessThan(titleBox.y + titleBox.height);
    }

    const columns = dialog.locator('.source-columns');
    await expect(columns).toBeVisible();
    expect(await columns.evaluate(gridColumnCount)).toBe(3);

    const row = dialog.locator('[data-source-id="src-1"]');
    const infoBox = await row.locator('.source-info').boundingBox();
    const syncBox = await row.locator('.sync').boundingBox();
    const actionsBox = await row.locator('.source-actions').boundingBox();
    expect(infoBox).not.toBeNull();
    expect(syncBox).not.toBeNull();
    expect(actionsBox).not.toBeNull();
    if (infoBox && syncBox && actionsBox) {
      const center = (box: typeof infoBox) => box.y + box.height / 2;
      expect(Math.abs(center(infoBox) - center(syncBox))).toBeLessThan(6);
      expect(Math.abs(center(infoBox) - center(actionsBox))).toBeLessThan(6);
      expect(actionsBox.x).toBeGreaterThan(syncBox.x + syncBox.width - 1);
    }

    // 行内四个操作可见且可点击
    for (const name of ['立即更新 常用线路', '编辑 常用线路', '停用 常用线路', '删除 常用线路']) {
      const button = row.getByRole('button', { name });
      await expect(button).toBeVisible();
      const box = await button.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(43);
    }

    // 立即更新：显示更新中并禁用，随后在该行显示完成结果
    const update = row.getByRole('button', { name: '立即更新 常用线路' });
    await update.click();
    await expect(row.getByRole('button', { name: '正在更新 常用线路' })).toBeDisabled();
    await expect(row.locator('.source-task .task-status')).toHaveText('完成', { timeout: 5000 });
    await expect(row.getByRole('button', { name: '立即更新 常用线路' })).toBeEnabled();
    await expect(row.locator('.source-task')).toContainText('更新完成，已保存 132 个节点并重新检测。');
    await expectNoHorizontalOverflow(page);
  });

  test('手机 390 宽：自动更新时间在标题下，操作换到下一行', async ({ page }) => {
    const dialog = await openSources(page, 390, 844);
    const titleBox = await dialog.getByRole('heading', { name: '订阅源' }).boundingBox();
    const scheduleBox = await dialog.getByText('每天 03:00 自动更新').boundingBox();
    expect(titleBox).not.toBeNull();
    expect(scheduleBox).not.toBeNull();
    if (titleBox && scheduleBox) {
      expect(scheduleBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height - 2);
      expect(Math.abs(scheduleBox.x - titleBox.x)).toBeLessThan(4);
    }

    const row = dialog.locator('[data-source-id="src-1"]');
    const infoBox = await row.locator('.source-info').boundingBox();
    const actionsBox = await row.locator('.source-actions').boundingBox();
    expect(infoBox).not.toBeNull();
    expect(actionsBox).not.toBeNull();
    if (infoBox && actionsBox) {
      expect(actionsBox.y).toBeGreaterThanOrEqual(infoBox.y + infoBox.height - 2);
      const dialogBox = await dialog.boundingBox();
      if (dialogBox) {
        expect(actionsBox.x).toBeGreaterThanOrEqual(dialogBox.x);
        expect(actionsBox.x + actionsBox.width).toBeLessThanOrEqual(dialogBox.x + dialogBox.width + 1);
      }
    }
    for (const name of ['立即更新 常用线路', '编辑 常用线路', '停用 常用线路', '删除 常用线路']) {
      await expect(row.getByRole('button', { name })).toBeVisible();
    }
    await expectNoHorizontalOverflow(page);
  });

  test('320 宽：同步状态移到域名下方，四个操作与影响确认均无横向溢出且保持可达', async ({ page }) => {
    const dialog = await openSources(page, 320, 720);
    await expectNoHorizontalOverflow(page);
    const dialogBox = await dialog.boundingBox();
    expect(dialogBox).not.toBeNull();
    if (dialogBox) {
      expect(dialogBox.x).toBeGreaterThanOrEqual(0);
      expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(320);
    }

    const row = dialog.locator('[data-source-id="src-1"]');
    expect(await row.evaluate(gridColumnCount)).toBe(1);
    const domainBox = await row.locator('.source-domain').boundingBox();
    const syncBox = await row.locator('.sync').boundingBox();
    const actionsBox = await row.locator('.source-actions').boundingBox();
    expect(domainBox).not.toBeNull();
    expect(syncBox).not.toBeNull();
    expect(actionsBox).not.toBeNull();
    if (domainBox && syncBox && actionsBox) {
      expect(syncBox.y).toBeGreaterThanOrEqual(domainBox.y + domainBox.height - 2);
      expect(actionsBox.y).toBeGreaterThanOrEqual(syncBox.y + syncBox.height - 2);
    }
    for (const name of ['立即更新 常用线路', '编辑 常用线路', '停用 常用线路', '删除 常用线路']) {
      const button = row.getByRole('button', { name });
      await expect(button).toBeVisible();
      const box = await button.boundingBox();
      expect(box).not.toBeNull();
      if (box) {
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(320);
        expect(box.height).toBeGreaterThanOrEqual(43);
      }
    }

    // 影响确认在窄屏下完整展示且无溢出，取消默认聚焦
    await row.getByRole('button', { name: '删除 常用线路' }).click();
    await expect(dialog.getByRole('heading', { name: '删除订阅源' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
    await expect(dialog.getByText('影响范围', { exact: true })).toBeVisible();
    await expect(dialog.getByText('失效数量', { exact: true })).toBeVisible();
    await expect(dialog.getByText('重新生成', { exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('heading', { name: '订阅源' })).toBeVisible();
    await expect(row.getByText('常用线路')).toBeVisible();
  });
});
