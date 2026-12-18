import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createMockApi } from '../src/api/index.ts';
import { renderLoggedInApp, stubClipboard, stubExecCommand } from './helpers.tsx';

function failClipboard() {
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: async () => {
        throw new Error('clipboard denied');
      },
    },
    configurable: true,
    writable: true,
  });
  stubExecCommand(false);
}

async function openManageLinks(user: Awaited<ReturnType<typeof renderLoggedInApp>>['user']) {
  await user.click(screen.getByRole('button', { name: '管理链接' }));
  return screen.findByRole('dialog', { name: '管理链接' });
}

describe('快捷订阅复制与管理链接', () => {
  it('快捷地址按客户端与上限签发；管理链接可按短编号复制、取消无影响、确认撤销后失效', async () => {
    const { api, user } = await renderLoggedInApp();
    const writeText = stubClipboard(async () => undefined);

    await user.click(screen.getByRole('button', { name: '复制 Clash Provider' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/feeds/clash/5'),
    );
    await user.click(screen.getByRole('button', { name: '复制 QX Server Remote' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/feeds/qx/5'));

    const links = await api.home.listLinks();
    expect(links).toHaveLength(2);
    const clash = links.find((link) => link.kind === 'quick_provider');
    const qx = links.find((link) => link.kind === 'quick_server_remote');
    expect(clash).toMatchObject({
      client: 'clash',
      regionLimit: 5,
      url: 'https://proxyhub.example/feeds/clash/5',
    });
    expect(qx).toMatchObject({
      client: 'qx',
      regionLimit: 5,
      url: 'https://proxyhub.example/feeds/qx/5',
    });
    expect(clash?.shortId).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    expect(qx?.shortId).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    if (!clash || !qx) throw new Error('缺少已签发快捷链接');

    const dialog = await openManageLinks(user);
    expect(
      await within(dialog).findByText(`每地区最多 5 个 · 短编号 #${clash.shortId}`),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(`每地区最多 5 个 · 短编号 #${qx.shortId}`),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: `复制 #${clash.shortId} 的链接` }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(clash.url));
    expect(await within(dialog).findByText('✓ 已复制')).toBeInTheDocument();

    // 管理链接内复制失败：原位提示重试，恢复后重试同一地址且不新增记录
    failClipboard();
    const qxCopy = within(dialog).getByRole('button', { name: `复制 #${qx.shortId} 的链接` });
    await user.click(qxCopy);
    expect(await within(qxCopy).findByText('复制失败，重试')).toBeInTheDocument();
    expect(
      await screen.findByText(`复制 #${qx.shortId} 的链接：复制失败，请重试`),
    ).toBeInTheDocument();
    const retryWrite = stubClipboard(async () => undefined);
    await user.click(
      within(dialog).getByRole('button', { name: `复制 #${qx.shortId} 的链接，复制失败，请重试` }),
    );
    await waitFor(() => expect(retryWrite).toHaveBeenCalledWith(qx.url));
    expect(await api.home.listLinks()).toHaveLength(2);

    // 撤销确认显示客户端、上限与短编号；取消不改变任何地址
    const revokeClash = within(dialog).getByRole('button', { name: `撤销 #${clash.shortId} 的链接` });
    await user.click(revokeClash);
    expect(await within(dialog).findByRole('heading', { name: '撤销链接' })).toBeInTheDocument();
    expect(within(dialog).getByText('客户端').nextElementSibling).toHaveTextContent('Clash Provider');
    expect(within(dialog).getByText('每地区上限').nextElementSibling).toHaveTextContent('5 个');
    expect(within(dialog).getByText('短编号').nextElementSibling).toHaveTextContent(`#${clash.shortId}`);
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(cancel).toHaveFocus();
    await user.click(cancel);
    expect(await within(dialog).findByRole('heading', { name: '管理链接' })).toBeInTheDocument();
    expect(api.home.mock.linkStatus(clash.url)).toBe('active');
    expect(await api.home.listLinks()).toHaveLength(2);
    expect(within(dialog).getByRole('button', { name: `撤销 #${clash.shortId} 的链接` })).toHaveFocus();

    // 确认撤销只影响所选记录
    await user.click(within(dialog).getByRole('button', { name: `撤销 #${clash.shortId} 的链接` }));
    await user.click(await within(dialog).findByRole('button', { name: '确认撤销' }));
    await waitFor(() => expect(api.home.mock.linkStatus(clash.url)).toBe('revoked'));
    expect(await screen.findByText(`已撤销 #${clash.shortId} 的链接`)).toBeInTheDocument();
    expect(await within(dialog).findByRole('heading', { name: '管理链接' })).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).queryByText(new RegExp(clash.shortId))).not.toBeInTheDocument(),
    );
    expect(within(dialog).getByText(new RegExp(qx.shortId))).toBeInTheDocument();
    expect(api.home.mock.linkStatus(qx.url)).toBe('active');
    expect(await api.home.listLinks()).toHaveLength(1);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '管理链接' })).toHaveFocus();
  });

  it('快捷地址按客户端与上限复用：1→5→1 得到最初地址，撤销重新签发新地址', async () => {
    const api = createMockApi();
    await api.home.setLimit(1);
    const clash1 = await api.home.getQuickLink('clash');
    await api.home.setLimit(5);
    const clash5 = await api.home.getQuickLink('clash');
    const qx5 = await api.home.getQuickLink('qx');
    await api.home.setLimit(1);
    const again1 = await api.home.getQuickLink('clash');

    expect(clash1).toBe('https://proxyhub.example/feeds/clash/1');
    expect(clash5).toBe('https://proxyhub.example/feeds/clash/5');
    expect(qx5).toBe('https://proxyhub.example/feeds/qx/5');
    expect(again1).toBe(clash1);
    const links = await api.home.listLinks();
    expect(links).toHaveLength(3);
    expect(links.map((link) => link.url).sort()).toEqual(
      [clash1, clash5, qx5].sort(),
    );

    const record = links.find((link) => link.url === clash1);
    if (!record) throw new Error('缺少 clash/1 记录');
    await api.home.revokeLink(record.id);
    expect(api.home.mock.linkStatus(clash1)).toBe('revoked');
    const newClash1 = await api.home.getQuickLink('clash');
    expect(newClash1).not.toBe(clash1);
    expect(api.home.mock.linkStatus(newClash1)).toBe('active');
    const after = await api.home.listLinks();
    const currentClash1 = after.filter(
      (link) =>
        link.kind === 'quick_provider' && link.client === 'clash' && link.regionLimit === 1,
    );
    expect(currentClash1).toHaveLength(1);
    expect(currentClash1[0]?.url).toBe(newClash1);
    expect(currentClash1[0]?.shortId).not.toBe(record.shortId);
    expect(after.some((link) => link.url === clash5)).toBe(true);
    expect(after.some((link) => link.url === qx5)).toBe(true);
  });

  it('切换首页上限产生新组合地址并保留旧上限记录，且不改变已有订阅链接', async () => {
    const { api, user } = await renderLoggedInApp();
    const writeText = stubClipboard(async () => undefined);
    await user.click(screen.getByRole('button', { name: '复制 Clash Provider' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/feeds/clash/5'),
    );
    await user.click(screen.getByRole('button', { name: '每个地区最多 5 个' }));
    const menu = await screen.findByRole('group', { name: '每个地区最多保留的出口数' });
    await user.click(within(menu).getByRole('button', { name: '每个地区 1 个' }));
    await user.click(screen.getByRole('button', { name: '复制 QX Server Remote' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/feeds/qx/1'),
    );
    const links = await api.home.listLinks();
    expect(links).toHaveLength(2);
    expect(links.find((link) => link.kind === 'quick_provider')).toMatchObject({ regionLimit: 5 });
    expect(links.find((link) => link.kind === 'quick_server_remote')).toMatchObject({
      regionLimit: 1,
    });
  });
});

describe('小火箭导出与管理链接', () => {
  it('导出弹窗复制链接并显示二维码；上限 5 改 1 后可在管理链接按短编号复制或撤销第 3 名', async () => {
    const { api, user } = await renderLoggedInApp();
    const writeText = stubClipboard(async () => undefined);

    const rocket = screen.getByRole('button', { name: '将东京 03导入 Shadowrocket' });
    await user.click(rocket);
    const exportDialog = await screen.findByRole('dialog', { name: '导出到 Shadowrocket' });
    expect(within(exportDialog).getByText('东京 03')).toBeInTheDocument();
    expect(await within(exportDialog).findByText(/短编号 #/)).toBeInTheDocument();
    expect(within(exportDialog).getByText(/来源 常用线路/)).toBeInTheDocument();

    await user.click(
      within(exportDialog).getByRole('button', { name: '复制「东京 03」的单节点订阅链接' }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/sr/jp-3'),
    );
    expect(await within(exportDialog).findByText('✓ 已复制')).toBeInTheDocument();

    const qrToggle = within(exportDialog).getByRole('button', { name: '显示二维码' });
    await waitFor(() => expect(qrToggle).toBeEnabled());
    await user.click(qrToggle);
    const qr = await within(exportDialog).findByRole('img', {
      name: '「东京 03」的导入二维码',
    });
    expect(qr.querySelector('path')?.getAttribute('d')).toMatch(/^M/);
    expect(within(exportDialog).getByRole('button', { name: '隐藏二维码' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await user.click(within(exportDialog).getByRole('button', { name: '隐藏二维码' }));
    expect(
      within(exportDialog).queryByRole('img', { name: '「东京 03」的导入二维码' }),
    ).not.toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(rocket).toHaveFocus();

    const links = await api.home.listLinks();
    const nodeLink = links.find((link) => link.kind === 'shadowrocket_node');
    expect(nodeLink).toMatchObject({
      nodeName: '东京 03',
      sourceName: '常用线路',
      url: 'https://proxyhub.example/sr/jp-3',
    });
    expect(nodeLink?.shortId).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    if (!nodeLink) throw new Error('缺少小火箭链接');

    // 上限 5 改 1：第 3 名移到折叠区，链接仍有效并在管理链接中保留
    await user.click(screen.getByRole('button', { name: '每个地区最多 5 个' }));
    await user.click(
      within(await screen.findByRole('group', { name: '每个地区最多保留的出口数' })).getByRole(
        'button',
        { name: '每个地区 1 个' },
      ),
    );
    expect(screen.getByRole('heading', { name: /优选节点 4/ })).toBeInTheDocument();
    expect(
      within(screen.getByRole('table', { name: '日本入选节点' }))
        .queryByRole('button', { name: '将东京 03导入 Shadowrocket' }),
    ).not.toBeInTheDocument();
    const jpArticle = screen.getByRole('article', { name: /日本/ });
    expect(screen.getAllByRole('article')[0]).toBe(jpArticle);
    const jpCard = within(jpArticle);
    await user.click(jpCard.getByText('超出地区上限 24 个'));
    const overflowTable = jpCard.getByRole('table', { name: '日本超出地区上限节点' });
    const overflowRocket = within(overflowTable).getByRole('button', { name: '将东京 03导入 Shadowrocket' });
    await user.click(overflowRocket);
    const overflowDialog = await screen.findByRole('dialog', { name: '导出到 Shadowrocket' });
    expect(await within(overflowDialog).findByText(`短编号 #${nodeLink.shortId}`, { exact: false })).toBeInTheDocument();
    const overflowQr = within(overflowDialog).getByRole('button', { name: '显示二维码' });
    await waitFor(() => expect(overflowQr).toBeEnabled());
    await user.click(overflowQr);
    expect(await within(overflowDialog).findByRole('img', { name: '「东京 03」的导入二维码' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(overflowRocket).toHaveFocus();
    expect(api.home.mock.linkStatus(nodeLink.url)).toBe('active');

    const dialog = await openManageLinks(user);
    expect(await within(dialog).findByRole('heading', { name: '小火箭' })).toBeInTheDocument();
    expect(within(dialog).getByText('东京 03')).toBeInTheDocument();
    expect(
      within(dialog).getByText(`来源：常用线路 · 短编号 #${nodeLink.shortId}`),
    ).toBeInTheDocument();

    const writeAgain = stubClipboard(async () => undefined);
    await user.click(within(dialog).getByRole('button', { name: `复制 #${nodeLink.shortId} 的链接` }));
    await waitFor(() => expect(writeAgain).toHaveBeenCalledWith(nodeLink.url));

    // 取消撤销无影响，焦点回到原撤销按钮
    await user.click(within(dialog).getByRole('button', { name: `撤销 #${nodeLink.shortId} 的链接` }));
    expect(await within(dialog).findByRole('heading', { name: '撤销链接' })).toBeInTheDocument();
    expect(within(dialog).getByText('来源').nextElementSibling).toHaveTextContent('常用线路');
    expect(within(dialog).getByText('节点').nextElementSibling).toHaveTextContent('东京 03');
    expect(within(dialog).getByText('短编号').nextElementSibling).toHaveTextContent(
      `#${nodeLink.shortId}`,
    );
    expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(await within(dialog).findByRole('heading', { name: '管理链接' })).toBeInTheDocument();
    expect(api.home.mock.linkStatus(nodeLink.url)).toBe('active');
    expect(await api.home.listLinks()).toHaveLength(1);
    expect(within(dialog).getByRole('button', { name: `撤销 #${nodeLink.shortId} 的链接` })).toHaveFocus();

    // 确认撤销：原地址永久失效
    await user.click(within(dialog).getByRole('button', { name: `撤销 #${nodeLink.shortId} 的链接` }));
    await user.click(await within(dialog).findByRole('button', { name: '确认撤销' }));
    await waitFor(() => expect(api.home.mock.linkStatus(nodeLink.url)).toBe('revoked'));
    await waitFor(() =>
      expect(within(dialog).queryByText(new RegExp(`#${nodeLink.shortId}`))).not.toBeInTheDocument(),
    );
    expect(await api.home.listLinks()).toHaveLength(0);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // 改回上限 5：节点重新显示，旧链接不复活；再次导出生成新地址
    await user.click(screen.getByRole('button', { name: '每个地区最多 1 个' }));
    await user.click(
      within(await screen.findByRole('group', { name: '每个地区最多保留的出口数' })).getByRole(
        'button',
        { name: '每个地区 5 个' },
      ),
    );
    const rocketAgain = await screen.findByRole('button', { name: '将东京 03导入 Shadowrocket' });
    const emptyDialog = await openManageLinks(user);
    expect(await within(emptyDialog).findByText('还没有签发的小火箭单节点订阅。')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(rocketAgain);
    const exportAgain = await screen.findByRole('dialog', { name: '导出到 Shadowrocket' });
    let regenerated = (await api.home.listLinks())[0];
    await waitFor(async () => {
      const latest = await api.home.listLinks();
      expect(latest).toHaveLength(1);
      regenerated = latest[0];
    });
    if (!regenerated) throw new Error('缺少重新签发的链接');
    expect(regenerated.url).not.toBe(nodeLink.url);
    expect(regenerated.shortId).not.toBe(nodeLink.shortId);
    expect(api.home.mock.linkStatus(nodeLink.url)).toBe('revoked');
    expect(api.home.mock.linkStatus(regenerated.url)).toBe('active');
    expect(
      await within(exportAgain).findByText(new RegExp(`短编号 #${regenerated.shortId}`)),
    ).toBeInTheDocument();
  });
});
