import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const PASSWORD = 'proxyhub-demo';

async function mockLogin(page: Page, query = '') {
  await page.goto(`/?mock=${query}`);
  if (query.split(',').includes('authenticated')) {
    await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();
    return;
  }
  await page.getByRole('heading', { name: '管理员登录' }).waitFor();
  await page.getByLabel('管理密码').fill(PASSWORD);
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();
}

async function installClipboard(page: Page) {
  await page.addInitScript(() => {
    const state = { copied: [] as string[], fail: false };
    (window as unknown as { __ph28Copy: typeof state }).__ph28Copy = state;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (state.fail) throw new Error('剪贴板被拒绝');
          state.copied.push(text);
        },
      },
    });
    document.execCommand = () => false;
  });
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

async function chooseLimit(page: Page, current: number, option: string) {
  await page.getByRole('button', { name: `每个地区最多 ${current} 个` }).click();
  const menu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
  await expect(menu).toBeVisible();
  await menu.getByRole('button', { name: option }).click();
  await expect(menu).toBeHidden();
}

test.describe('PH28 回归：登录、状态、隐藏链接与窄屏键盘', () => {
  test('登录显隐、30 天选项、限流、到期重登、退出与改密（演示模拟接口）', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?mock=uninitialized');
    await expect(page.getByRole('heading', { name: 'ProxyHub 尚未初始化' })).toBeVisible();
    await expect(page.getByLabel('管理密码')).toHaveCount(0);

    await page.goto('/?mock=expired');
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
    await expect(page.getByRole('status')).toHaveText('登录已过期，请重新登录。');
    await expect(page.getByText('优选节点')).toHaveCount(0);

    await page.goto('/?mock=');
    const password = page.getByLabel('管理密码');
    await expect(password).toHaveAttribute('type', 'password');
    await page.getByRole('button', { name: '显示密码' }).click();
    await expect(password).toHaveAttribute('type', 'text');
    await expect(page.getByRole('button', { name: '隐藏密码' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '隐藏密码' }).click();
    await expect(password).toHaveAttribute('type', 'password');
    await expect(page.getByLabel('保持登录 30 天')).toBeVisible();

    await password.fill(PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByRole('heading', { name: /优选节点/ })).toBeVisible();

    // 退出登录后提示并回到登录页
    await page.getByRole('button', { name: '退出登录' }).click();
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
    await expect(page.getByRole('status')).toHaveText('已退出登录。');

    // 改密校验与成功后需重新登录
    await page.getByLabel('管理密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    await page.getByRole('button', { name: '修改密码' }).click();
    const dialog = page.getByRole('dialog', { name: '修改管理密码' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '保存新密码' }).click();
    await expect(dialog.getByText('请输入当前密码')).toBeVisible();
    await expect(dialog.getByText('新密码至少需要 8 个字符')).toBeVisible();
    await dialog.getByLabel('当前密码', { exact: true }).fill('wrong-current');
    await dialog.getByLabel('新密码', { exact: true }).fill('new-password-1');
    await dialog.getByLabel('确认新密码', { exact: true }).fill('new-password-1');
    await dialog.getByRole('button', { name: '保存新密码' }).click();
    await expect(dialog.getByText('当前密码不正确')).toBeVisible();
    await dialog.getByLabel('当前密码', { exact: true }).fill(PASSWORD);
    await dialog.getByRole('button', { name: '保存新密码' }).click();
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
    await expect(page.getByRole('status')).toHaveText('密码已修改，请使用新密码重新登录。');

    // 限流倒计时
    await page.goto('/?mock=rate-limited');
    await page.getByLabel('管理密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByRole('alert').filter({ hasText: '登录尝试过于频繁' })).toBeVisible();
    await expect(page.getByRole('button', { name: /请稍后重试/ })).toBeDisabled();
    await expectNoHorizontalOverflow(page);
  });

  test('来源全停、无缓存、沿用旧版、暂停、全拒、缓存复测与单源混合状态', async ({ page, context }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.clock.install();
    const feedback = page.getByRole('status').filter({ has: page.getByRole('button', { name: '关闭提示' }) });
    for (const scenario of ['unpublished', 'disabled', 'no-cache']) {
      await page.goto(`/?mock=authenticated,${scenario}`);
      await expect(page.getByRole('heading', { name: /优选节点 0/ })).toBeVisible();
      await expect(page.getByRole('button', { name: '复制 Clash Provider' })).toHaveCount(0);
    }
    await page.goto('/?mock=authenticated,unpublished');
    await expect(page.getByRole('heading', { name: '还没有订阅源' })).toBeVisible();
    await expect(page.getByRole('button', { name: '添加订阅源' })).toBeVisible();
    await page.goto('/?mock=authenticated,disabled');
    await expect(page.getByRole('heading', { name: '所有订阅源已停用' })).toBeVisible();
    await expect(page.getByRole('button', { name: '管理订阅源' })).toBeVisible();
    await page.goto('/?mock=authenticated,no-cache');
    await expect(page.getByRole('heading', { name: '订阅源拉取失败，暂无可用缓存' })).toBeVisible();
    await expect(page.getByRole('button', { name: '更换来源重试' })).toBeVisible();

    await page.goto('/?mock=authenticated,carried-over');
    await expect(page.getByRole('heading', { name: /优选节点 4/ })).toBeVisible();
    await expect(page.locator('.carry-note')).toContainText('沿用旧结果：4 个节点');
    await expect(page.locator('.carry-note')).toContainText('常用线路、备用线路');
    await expect(page.locator('.carry-note')).toContainText('最早确认时间');
    await expect(page.getByText('上次通过').first()).toBeVisible();
    await expect(page.getByText('Gemini 可访问')).toHaveCount(0);
    await expect(feedback).toContainText('本轮仅检测');
    await page.clock.fastForward(4000);
    await expect(feedback).toHaveCount(0);
    await expect(page.locator('.carry-note')).toBeVisible();

    await page.goto('/?mock=authenticated,suspended');
    await expect(page.getByRole('heading', { name: '分发已暂停' })).toBeVisible();
    await expect(page.locator('dt', { hasText: '影响范围' }).locator('xpath=following-sibling::dd')).toHaveText('全部分发');
    await expect(page.locator('dt', { hasText: '暂停原因' }).locator('xpath=following-sibling::dd')).toHaveText('无法确认失效项已撤下');
    await expect(page.getByRole('button', { name: '复制 Clash Provider' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '管理链接' })).toHaveCount(0);
    await page.clock.fastForward(6000);
    await expect(page.getByRole('heading', { name: '分发已暂停' })).toBeVisible();

    await page.goto('/?mock=authenticated,cache-retest');
    await expect(feedback).toContainText('缓存复测通过');
    await expect(feedback).toContainText('旅行线路');
    await expect(page.getByText('上次通过')).toHaveCount(0);
    await page.clock.fastForward(4000);
    await expect(feedback).toBeVisible();
    await page.clock.fastForward(2000);
    await expect(feedback).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('button', { name: '已检测 246 个节点 · 查看明细' })).toBeVisible();
    await expect(feedback).toHaveCount(0);
    const otherTab = await context.newPage();
    await otherTab.goto('/?mock=authenticated,cache-retest');
    await expect(otherTab.getByRole('status').filter({ hasText: '缓存复测通过' })).toBeVisible();
    await otherTab.close();
    await page.getByRole('button', { name: '已检测 246 个节点 · 查看明细' }).click();
    await expect(page.getByRole('dialog', { name: '本轮检测结果' })).toContainText('缓存复测通过');

    await page.goto('/?mock=authenticated,single-source');
    await expect(page.getByRole('heading', { name: /优选节点 6/ })).toBeVisible();
    await expect(page.getByText(/本轮仅检测「常用线路」2 个节点；当前分发 6 个节点/)).toBeVisible();
    await expect(page.getByText('Gemini 可访问 2 个')).toBeVisible();
    await expect(page.getByText('上次通过 2 个')).toBeVisible();
    await feedback.getByRole('button', { name: '关闭提示' }).click();
    await expect(feedback).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: /优选节点 6/ })).toBeVisible();
    await expect(feedback).toHaveCount(0);

    await page.goto('/?mock=authenticated,empty');
    await expect(page.getByRole('heading', { name: '本轮没有节点入选' })).toBeVisible();
    await expect(page.getByText('246 个节点均提示 Gemini 访问受限。')).toBeVisible();
    await page.getByRole('button', { name: '查看检测结果' }).click();
    const results = page.getByRole('dialog', { name: '本轮检测结果' });
    await expect(results.getByText('0 个可访问')).toBeVisible();
    await expect(results.locator('dt', { hasText: 'Gemini 访问受限' }).locator('xpath=following-sibling::dd')).toHaveText('246');
    await expect(results.getByText('出口与延迟')).toHaveCount(0);
  });

  test('草图计数与原因核对：246/154/58、上限 4/18/28、原因独立计数与筛选不重测', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockLogin(page, 'authenticated');
    await expect(page.getByRole('heading', { name: /优选节点 18/ })).toBeVisible();
    await expect(page.locator('.summary')).toContainText('已检测 246 个节点');
    await expect(page.locator('.summary')).toContainText('4 个国家和地区');

    const readResults = async () => {
      await page.getByRole('button', { name: /已检测 246 个节点/ }).click();
      const dialog = page.getByRole('dialog', { name: '本轮检测结果' });
      await expect(dialog).toBeVisible();
      const valueOf = async (label: string) =>
        (await dialog.locator('dt', { hasText: label }).locator('xpath=following-sibling::dd').innerText()).trim();
      const data = {
        accessible: await dialog.locator('.result-heading').first().innerText(),
        ranked: await dialog.locator('.result-heading').nth(1).innerText(),
        restricted: await valueOf('Gemini 访问受限'),
        unknown: await valueOf('暂时无法确认'),
        unlocated: await valueOf('出口地区未知'),
        egressChanged: await valueOf('出口 IP 发生变化'),
        latencyFailed: await valueOf('延迟检测失败'),
        duplicate: await valueOf('出口重复'),
        overLimit: await valueOf('超出地区上限'),
      };
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      return data;
    };

    const at5 = await readResults();
    expect(at5.accessible).toContain('154 个可访问');
    expect(at5.ranked).toContain('去重后 58 个可排名出口');
    expect(at5).toMatchObject({
      restricted: '59',
      unknown: '33',
      unlocated: '1',
      egressChanged: '6',
      latencyFailed: '4',
      duplicate: '85',
      overLimit: '40',
    });

    await chooseLimit(page, 5, '每个地区 1 个');
    await expect(page.getByRole('heading', { name: /优选节点 4/ })).toBeVisible();
    const at1 = await readResults();
    expect(at1.overLimit).toBe('54');

    await chooseLimit(page, 1, '每个地区 10 个');
    await expect(page.getByRole('heading', { name: /优选节点 28/ })).toBeVisible();
    const at10 = await readResults();
    expect(at10.overLimit).toBe('30');

    await chooseLimit(page, 10, '每个地区 5 个');
    await expect(page.getByRole('heading', { name: /优选节点 18/ })).toBeVisible();
  });

  test('隐藏链接管理：上限 5→1 后第 3 名小火箭仍可复制、取消、撤销，改回 5 不复活', async ({ page }) => {
    await installClipboard(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockLogin(page, 'authenticated');
    await page.getByRole('button', { name: '将东京 03导入 Shadowrocket' }).click();
    const exportDialog = page.getByRole('dialog', { name: '导出到 Shadowrocket' });
    await expect(exportDialog).toBeVisible();
    const meta = await exportDialog.locator('.export-meta').innerText();
    const shortId1 = /短编号 #([2-9A-HJ-NP-Z]{6})/.exec(meta.replace(/\s+/g, ' '))?.[1] ?? '';
    expect(shortId1).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    await exportDialog.getByRole('button', { name: '复制「东京 03」的单节点订阅链接' }).click();
    const copied = async () =>
      (await page.evaluate(() => (window as unknown as { __ph28Copy: { copied: string[] } }).__ph28Copy.copied));
    await expect.poll(async () => (await copied()).length).toBe(1);
    const firstUrl = (await copied())[0]!;
    await page.keyboard.press('Escape');
    await expect(exportDialog).toBeHidden();

    await chooseLimit(page, 5, '每个地区 1 个');
    await expect(page.getByRole('heading', { name: /优选节点 4/ })).toBeVisible();
    await expect(page.getByRole('button', { name: '将东京 03导入 Shadowrocket' })).toHaveCount(0);

    await page.getByRole('button', { name: '管理链接' }).click();
    const manage = page.getByRole('dialog', { name: '管理链接' });
    await expect(manage).toContainText('东京 03');
    await expect(manage).toContainText(`短编号 #${shortId1}`);
    await manage.getByRole('button', { name: `复制 #${shortId1} 的链接` }).click();
    await expect.poll(async () => (await copied()).length).toBe(2);
    expect((await copied())[1]).toBe(firstUrl);

    await manage.getByRole('button', { name: `撤销 #${shortId1} 的链接` }).click();
    const confirm = page.getByRole('dialog', { name: '撤销链接' });
    await expect(confirm.getByRole('button', { name: '取消' })).toBeFocused();
    await confirm.getByRole('button', { name: '取消' }).click();
    await expect(manage.getByRole('heading', { name: '管理链接' })).toBeVisible();
    await expect(manage).toContainText(`短编号 #${shortId1}`);

    await manage.getByRole('button', { name: `撤销 #${shortId1} 的链接` }).click();
    await page.getByRole('button', { name: '确认撤销' }).click();
    await expect(manage.getByRole('heading', { name: '管理链接' })).toBeVisible();
    await expect(manage).not.toContainText(`#${shortId1}`);
    await page.keyboard.press('Escape');
    await expect(manage).toBeHidden();
    await expect(page.getByRole('button', { name: '管理链接' })).toBeFocused();

    await chooseLimit(page, 1, '每个地区 5 个');
    await expect(page.getByRole('heading', { name: /优选节点 18/ })).toBeVisible();
    await page.getByRole('button', { name: '将东京 03导入 Shadowrocket' }).click();
    await expect(exportDialog.locator('.export-meta')).toContainText(/短编号 #/);
    const meta2 = await exportDialog.locator('.export-meta').innerText();
    const shortId2 = /短编号 #([2-9A-HJ-NP-Z]{6})/.exec(meta2.replace(/\s+/g, ' '))?.[1] ?? '';
    expect(shortId2).not.toBe(shortId1);
    await exportDialog.getByRole('button', { name: '复制「东京 03」的单节点订阅链接' }).click();
    await expect.poll(async () => (await copied()).length).toBe(3);
    expect((await copied())[2]).not.toBe(firstUrl);
  });

  test('390×844 首屏、320 长 IPv6、200% 缩放、菜单焦点、Esc 层级与对比度/触控目标', async ({ page }) => {
    await mockLogin(page, 'authenticated');

    // 390×844：两个复制按钮与首组 5 个节点完整在首屏内
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?mock=authenticated');
    await expect(page.getByRole('heading', { name: /优选节点 18/ })).toBeVisible();
    const geometry = await page.evaluate(() => {
      const box = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { bottom: Math.round(r.bottom) };
      };
      const rows = Array.from(document.querySelectorAll('.region-card:first-of-type tbody tr'));
      return {
        clash: box('.feedactions .copy-button:nth-of-type(1)'),
        qx: box('.feedactions .copy-button:nth-of-type(2)'),
        lockButton: box('.manage-links-button'),
        lastRow: rows[4] ? Math.round(rows[4].getBoundingClientRect().bottom) : null,
        rowCount: rows.length,
      };
    });
    expect(geometry.clash?.bottom).toBeLessThanOrEqual(844);
    expect(geometry.qx?.bottom).toBeLessThanOrEqual(844);
    expect(geometry.lockButton?.bottom).toBeLessThanOrEqual(844);
    expect(geometry.rowCount).toBe(5);
    expect(geometry.lastRow).toBeLessThanOrEqual(844);
    await expectNoHorizontalOverflow(page);

    // 菜单打开后焦点进入菜单，Esc 返回触发按钮
    await page.getByRole('button', { name: '每个地区最多 5 个' }).click();
    const menu = page.getByRole('group', { name: '每个地区最多保留的出口数' });
    await expect(menu).toBeVisible();
    await expect.poll(async () =>
      page.evaluate(() => {
        const group = document.querySelector('[role="group"][aria-label="每个地区最多保留的出口数"]');
        return Boolean(group && group.contains(document.activeElement));
      }),
    ).toBe(true);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(page.getByRole('button', { name: '每个地区最多 5 个' })).toBeFocused();

    // 对比度与触控目标（首屏）
    const a11y = await page.evaluate(() => {
      const parse = (value: string) => {
        const match = value.match(/rgba?\(([^)]+)\)/);
        if (!match) return null;
        const parts = match[1].split(',').map((item) => Number(item.trim()));
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
      };
      const lum = (c: { r: number; g: number; b: number }) => {
        const conv = (v: number) => {
          const x = v / 255;
          return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * conv(c.r) + 0.7152 * conv(c.g) + 0.0722 * conv(c.b);
      };
      const blend = (fg: any, bg: any) => ({
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
        a: 1,
      });
      const bgOf = (el: Element) => {
        const layers: any[] = [];
        let node: Element | null = el;
        while (node) {
          const color = parse(getComputedStyle(node).backgroundColor);
          if (color && color.a > 0) {
            layers.push(color);
            if (color.a >= 1) break;
          }
          node = node.parentElement;
        }
        let bg = { r: 255, g: 255, b: 255, a: 1 };
        for (let i = layers.length - 1; i >= 0; i -= 1) bg = blend(layers[i], bg);
        return bg;
      };
      const ratios: number[] = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const seen = new Set<Element>();
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = (node.textContent ?? '').trim();
        const el = node.parentElement;
        if (!text || !el || seen.has(el)) continue;
        seen.add(el);
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none') continue;
        const fgRaw = parse(style.color);
        if (!fgRaw) continue;
        const bg = bgOf(el);
        const fg = fgRaw.a < 1 ? blend(fgRaw, bg) : fgRaw;
        const l1 = lum(fg);
        const l2 = lum(bg);
        ratios.push((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05));
      }
      const targets = Array.from(
        document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, summary, label:has(input[type="radio"]), label:has(input[type="checkbox"])'),
      )
        .filter((el) => {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        })
        .map((el) => {
          const input = el as HTMLInputElement;
          const hiddenChoice = el.tagName === 'INPUT' && (input.type === 'radio' || input.type === 'checkbox');
          const box = hiddenChoice ? (el.closest('label')?.getBoundingClientRect() ?? el.getBoundingClientRect()) : el.getBoundingClientRect();
          return Math.round(box.height);
        });
      return {
        minContrast: ratios.length > 0 ? Math.min(...ratios) : 0,
        minTargetHeight: targets.length > 0 ? Math.min(...targets) : 0,
      };
    });
    expect(a11y.minContrast).toBeGreaterThanOrEqual(4.5);
    expect(a11y.minTargetHeight).toBeGreaterThanOrEqual(44);

    // 200% 页面缩放等价 CSS 视口（640×450）
    await page.setViewportSize({ width: 640, height: 450 });
    await page.goto('/?mock=authenticated');
    await expect(page.getByRole('heading', { name: /优选节点 18/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // 320 + 长 IPv6：无横向溢出，延迟与操作不被遮挡
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto('/?mock=authenticated,long-ipv6');
    await expect(page.getByRole('heading', { name: /优选节点 18/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    const row = page.locator('.region-card').first().locator('tbody tr').first();
    await expect(row.locator('td.node-ip')).toContainText('2001:db8:');
    const rowBox = await row.boundingBox();
    expect(rowBox?.height ?? 0).toBeGreaterThan(46);
    const cardBox = await page.locator('.region-card').first().boundingBox();
    for (const locator of [row.locator('td.node-latency'), row.getByRole('button', { name: / Shadowrocket/ })]) {
      await expect(locator).toBeVisible();
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      if (box && cardBox) {
        expect(box.x).toBeGreaterThanOrEqual(cardBox.x);
        expect(box.x + box.width).toBeLessThanOrEqual(Math.min(320, cardBox.x + cardBox.width + 1));
      }
    }
  });

  test('无已保存模板时仅可上传，保存失败聚焦文件控件，首次保存后可选择模板', async ({ page }) => {
    await installClipboard(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await mockLogin(page, 'authenticated,no-saved-templates');
    await page.getByRole('button', { name: '配置订阅', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const upload = dialog.getByLabel('上传模板文件');
    const savedTemplates = dialog.getByLabel('选择模板文件');
    const save = dialog.getByRole('button', { name: '保存并复制链接' });
    await expect(dialog.getByText('上传新文件')).toBeVisible();
    await expect(savedTemplates).toHaveCount(0);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(upload).toHaveAccessibleDescription('暂无已保存模板，请上传模板文件');

    await dialog.getByLabel('订阅名称').fill('首份配置');
    await save.press('Enter');
    await expect(upload).toBeFocused();
    await expect(upload).toHaveAccessibleDescription('请先上传有效的模板文件');
    await expect(dialog.getByRole('alert')).toHaveText('请先上传有效的模板文件');

    await upload.setInputFiles(fileURLToPath(
      new URL('../../../fixtures/templates/clash/dns-shared-reference.yaml', import.meta.url),
    ));
    await expect(dialog.getByRole('radio', { name: /main/ })).toBeChecked();
    await expect(dialog.getByText('本次上传 · 仅用于当前新订阅')).toBeVisible();
    await expect(dialog.getByRole('group', { name: '脱敏预览' })).toContainText('dns-shared-reference.yaml');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(savedTemplates).toHaveCount(0);
    await save.click();
    await expect(dialog.getByText('首份配置', { exact: true })).toBeVisible();
    const copied = await page.evaluate(
      () => (window as unknown as { __ph28Copy: { copied: string[] } }).__ph28Copy.copied,
    );
    expect(copied).toHaveLength(1);
    await dialog.getByRole('button', { name: '新建订阅' }).click();
    await expect(savedTemplates.locator('option:checked')).toHaveText('dns-shared-reference.yaml');
    await expectNoHorizontalOverflow(page);
  });

  test('配置表单边界、禁用本地存储与复制失败重试（浏览器）', async ({ page, context }) => {
    await installClipboard(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await mockLogin(page, 'authenticated');
    await page.getByRole('button', { name: '配置订阅', exact: true }).click();
    const dialog = page.locator('[role="dialog"]');
    await expect(dialog.getByRole('heading', { name: '新建配置订阅' })).toBeVisible();

    // 空白名称拒绝并聚焦
    await dialog.getByLabel('订阅名称').fill('   ');
    await expect(dialog.getByRole('radiogroup', { name: '替换项' }).getByRole('radio').first()).toBeVisible();
    await dialog.getByRole('radiogroup', { name: '替换项' }).getByRole('radio').first().check();
    await dialog.getByRole('button', { name: '保存并复制链接' }).click();
    await expect(dialog.getByRole('alert').filter({ hasText: '请填写订阅名称' })).toBeVisible();
    await expect(dialog.getByLabel('订阅名称')).toBeFocused();

    // 复制失败保留已保存订阅并重试同一地址
    await page.evaluate(() => {
      (window as unknown as { __ph28Copy: { fail: boolean } }).__ph28Copy.fail = true;
    });
    await dialog.getByLabel('订阅名称').fill('复制失败保留');
    await dialog.getByRole('button', { name: '保存并复制链接' }).click();
    await expect(dialog.getByRole('heading', { name: /配置订阅/ })).toBeVisible();
    await expect(dialog.getByRole('alert').filter({ hasText: '已保存，但复制链接失败' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: /复制失败，请重试/ })).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __ph28Copy: { fail: boolean } }).__ph28Copy.fail = false;
    });
    await dialog.getByRole('button', { name: /复制失败，请重试/ }).click();
    await expect(dialog.getByText('✓ 已复制')).toBeVisible();
    const attempts = await page.evaluate(
      () => (window as unknown as { __ph28Copy: { copied: string[] } }).__ph28Copy.copied,
    );
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toContain('https://proxyhub.example/config/');

    // 取消删除保持原记录
    await dialog.getByRole('button', { name: /的详情和操作/ }).click();
    await page.getByRole('group', { name: '订阅详情和操作' }).getByRole('button', { name: '删除' }).click();
    await expect(dialog.getByRole('heading', { name: '删除配置订阅' })).toBeVisible();
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog.getByRole('heading', { name: '配置订阅' })).toBeVisible();
    await expect(dialog.getByText('复制失败保留')).toBeVisible();

    // 禁用本地存储的新上下文中仍可完成登录与配置新建
    const blocked = await context.browser()?.newContext({ viewport: { width: 1280, height: 900 } });
    if (blocked) {
      await blocked.addInitScript(() => {
        const blockedFn = () => {
          throw new DOMException('localStorage disabled', 'SecurityError');
        };
        try {
          Object.defineProperty(window, 'localStorage', { configurable: true, get: blockedFn });
        } catch {
          // 忽略不可重定义
        }
        for (const method of ['getItem', 'setItem', 'removeItem', 'clear', 'key']) {
          try {
            (Storage.prototype as unknown as Record<string, () => never>)[method] = blockedFn;
          } catch {
            // 忽略只读属性
          }
        }
      });
      const blockedPage = await blocked.newPage();
      const pageErrors: string[] = [];
      blockedPage.on('pageerror', (error) => pageErrors.push(error.message));
      await mockLogin(blockedPage, 'authenticated');
      await blockedPage.getByRole('button', { name: '配置订阅', exact: true }).click();
      const blockedDialog = blockedPage.locator('[role="dialog"]');
      await expect(blockedDialog.getByRole('heading', { name: '新建配置订阅' })).toBeVisible();
      await blockedDialog.getByLabel('订阅名称').fill('无存储也能保存');
      await blockedDialog.getByRole('radiogroup', { name: '替换项' }).getByRole('radio').first().check();
      await blockedDialog.getByRole('button', { name: '保存并复制链接' }).click();
      await expect(blockedDialog.getByRole('heading', { name: /配置订阅/ })).toBeVisible();
      await expect(blockedDialog.getByText('无存储也能保存')).toBeVisible();
      expect(pageErrors).toEqual([]);
      await blocked.close();
    }
  });
});
