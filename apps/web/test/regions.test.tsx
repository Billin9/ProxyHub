import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderLoggedInApp, stubClipboard, stubExecCommand } from './helpers.tsx';

describe('订阅源区域（模拟接口）', () => {
  it('列表展示同步状态；表单校验失败聚焦字段，保存后更新列表和页头数量并返回焦点', async () => {
    const { user } = await renderLoggedInApp();
    const trigger = screen.getByRole('button', { name: /订阅源 3/ });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: '订阅源' });

    expect(within(dialog).getByText('每天 03:00 自动更新')).toBeInTheDocument();
    expect(await within(dialog).findByText('常用线路')).toBeInTheDocument();
    expect(within(dialog).getByText('拉取超时 · 正在使用缓存')).toBeInTheDocument();
    expect(within(dialog).getAllByText(/上次成功/)).toHaveLength(3);

    await user.click(within(dialog).getByRole('button', { name: /添加订阅/ }));
    expect(within(dialog).getByRole('heading', { name: '添加订阅' })).toBeInTheDocument();
    const nameInput = within(dialog).getByLabelText('订阅名称');
    const urlInput = within(dialog).getByLabelText('订阅链接');
    expect(nameInput).toHaveFocus();

    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(within(dialog).getByText('请填写订阅名称')).toBeInTheDocument();
    expect(within(dialog).getByText('请填写订阅链接')).toBeInTheDocument();
    expect(nameInput).toHaveFocus();

    await user.type(nameInput, '新线路');
    await user.type(urlInput, 'http://insecure.example/sub');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(within(dialog).getByText('请填写有效的 HTTPS 订阅链接')).toBeInTheDocument();
    expect(urlInput).toHaveFocus();

    await user.clear(urlInput);
    await user.type(urlInput, 'https://new.example.com/sub');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(await within(dialog).findByText('新线路')).toBeInTheDocument();
    expect(within(dialog).getByText('new.example.com')).toBeInTheDocument();
    expect(
      screen.getByTestId('app-shell').querySelector('button[aria-label^="订阅源"]')?.getAttribute('aria-label'),
    ).toBe('订阅源 4 个');
    expect(await screen.findByText('已添加订阅源「新线路」')).toBeInTheDocument();
    const addButton = within(dialog).getByRole('button', { name: /添加订阅/ });
    expect(addButton).toHaveFocus();

    // 编辑：取消返回列表并回到编辑按钮
    await user.click(within(dialog).getByRole('button', { name: '编辑 新线路' }));
    expect(within(dialog).getByLabelText('订阅名称')).toHaveValue('新线路');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(within(dialog).getByRole('button', { name: '编辑 新线路' })).toHaveFocus();

    // 立即更新：只提交该源；完成后在该行显示结果（旅行线路拉取失败时保留缓存）
    const updateButton = within(dialog).getByRole('button', { name: '立即更新 旅行线路' });
    await user.click(updateButton);
    expect(within(dialog).getByText('更新中…')).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: '立即更新 旅行线路' })).toBeEnabled(),
    );
    const progress = within(dialog).getByRole('status', { name: '旅行线路更新进度' });
    expect(within(progress).getByText('已用缓存复测（38 个节点）。')).toBeInTheDocument();
    expect(within(progress).getByText('完成')).toBeInTheDocument();
    expect(within(dialog).getByText('拉取超时 · 正在使用缓存')).toBeInTheDocument();
  });

  it('删除确认默认聚焦取消，确认后清除该行并更新数量', async () => {
    const { user } = await renderLoggedInApp();
    const trigger = screen.getByRole('button', { name: /订阅源 3/ });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: '订阅源' });
    await within(dialog).findByText('常用线路');

    await user.click(within(dialog).getByRole('button', { name: '删除 旅行线路' }));
    expect(within(dialog).getByRole('heading', { name: '删除订阅源' })).toBeInTheDocument();
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(cancel).toHaveFocus();
    expect(within(dialog).getByText(/确定删除「旅行线路」吗/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '确认删除' })).toHaveAccessibleDescription(
      /确定删除「旅行线路」吗/,
    );

    await user.click(cancel);
    expect(within(dialog).getByRole('button', { name: '删除 旅行线路' })).toHaveFocus();

    await user.click(within(dialog).getByRole('button', { name: '删除 旅行线路' }));
    await user.click(within(dialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() =>
      expect(within(dialog).queryByText('旅行线路')).not.toBeInTheDocument(),
    );
    expect(
      screen.getByTestId('app-shell').querySelector('button[aria-label^="订阅源"]')?.getAttribute('aria-label'),
    ).toBe('订阅源 2 个');
    expect(await screen.findByText('已删除订阅源「旅行线路」')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /添加订阅/ })).toHaveFocus();
  });
});

describe('配置订阅区域（模拟接口）', () => {
  it('首次打开直接进入表单，表单内上限独立，保存并自动复制后置顶并支持改名、删除', async () => {
    const { api, user } = await renderLoggedInApp();
    const writeText = stubClipboard(async () => undefined);
    const trigger = screen.getByRole('button', { name: /配置订阅/ });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: /配置订阅/ });
    expect(await within(dialog).findByRole('heading', { name: '新建配置订阅' })).toBeInTheDocument();

    const nameInput = within(dialog).getByLabelText('订阅名称');
    expect(nameInput).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));
    expect(within(dialog).getByText('请填写订阅名称')).toBeInTheDocument();
    expect(nameInput).toHaveFocus();

    await user.type(nameInput, '日常精简版');

    // 表单内上限从首页带入 5，可在表单单独改为 3；不改动首页
    const limitButton = within(dialog).getByRole('button', { name: '每个地区最多 5 个' });
    await user.click(limitButton);
    const menu = await screen.findByRole('group', { name: '每个地区最多保留的出口数' });
    await user.click(within(menu).getByRole('button', { name: '每个地区 3 个' }));
    expect(within(dialog).getByRole('button', { name: '每个地区最多 3 个' })).toBeInTheDocument();
    expect(screen.getByTestId('app-shell').querySelector('.home-limit')?.textContent).toContain(
      '每个地区最多 5 个',
    );

    // 切换客户端与模板/替换项
    await user.click(within(dialog).getByRole('radio', { name: 'Quantumult X' }));
    expect(within(dialog).getByLabelText('选择模板文件')).toHaveValue('tpl-qx-daily');
    expect(within(dialog).getByText(/server_remote/)).toBeInTheDocument();
    await user.selectOptions(within(dialog).getByLabelText('选择模板文件'), 'tpl-qx-travel');
    expect(within(dialog).getByRole('radio', { name: /出差线路/ })).toBeChecked();

    await user.click(within(dialog).getByRole('radio', { name: 'Clash' }));
    await user.selectOptions(within(dialog).getByLabelText('选择模板文件'), 'tpl-clash-daily');
    await user.click(within(dialog).getByRole('radio', { name: /备用线路/ }));
    expect(within(dialog).getByText(/仅替换「/)).toHaveTextContent('备用线路');

    await user.click(within(dialog).getByRole('button', { name: '保存并复制链接' }));

    const stored = await api.subscriptions.list();
    expect(stored).toHaveLength(1);
    const saved = stored[0]!;
    expect(await within(dialog).findByText('日常精简版')).toBeInTheDocument();
    expect(within(dialog).getByText(`#${saved.shortId}`)).toBeInTheDocument();
    expect(within(dialog).getByText('Clash · 日常使用.yaml · 备用线路')).toBeInTheDocument();
    expect(within(dialog).getByText('3 个')).toBeInTheDocument();
    expect(await screen.findByText(`已保存订阅「日常精简版」#${saved.shortId}`)).toBeInTheDocument();
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/config/cfg-1'),
    );
    expect(saved).toMatchObject({
      name: '日常精简版',
      client: 'clash',
      file: '日常使用.yaml',
      targetId: '备用线路',
      targetLabel: '备用线路',
      limit: 3,
    });
    const originalLink = saved.link;

    // 首页上限没有被表单内调整改动
    expect(screen.queryByRole('heading', { name: '管理员登录' })).not.toBeInTheDocument();
    expect(document.querySelector('.app-shell')).not.toBeNull();

    // 详情菜单 → 重命名（链接保持不变）
    await user.click(
      within(dialog).getByRole('button', { name: `「日常精简版」#${saved.shortId} 的详情和操作` }),
    );
    const moreMenu = await screen.findByRole('group', { name: '订阅详情和操作' });
    await user.click(within(moreMenu).getByRole('button', { name: '重命名' }));
    expect(await within(dialog).findByRole('heading', { name: '重命名订阅' })).toBeInTheDocument();
    const renameInput = within(dialog).getByLabelText('订阅名称');
    expect(renameInput).toHaveValue('日常精简版');
    expect(renameInput).toHaveFocus();

    await user.clear(renameInput);
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(within(dialog).getByText('请填写订阅名称')).toBeInTheDocument();
    await user.type(renameInput, '日常完整版');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));
    expect(await within(dialog).findByText('日常完整版')).toBeInTheDocument();
    const renamedMore = within(dialog).getByRole('button', {
      name: `「日常完整版」#${saved.shortId} 的详情和操作`,
    });
    expect(await within(dialog).findByRole('button', {
      name: `「日常完整版」#${saved.shortId} 的详情和操作`,
    })).toHaveFocus();
    expect((await api.subscriptions.list())[0]?.link).toBe(originalLink);

    // 删除确认：取消返回列表并回到「…」；确认后列表为空则回到新建表单
    await user.click(renamedMore);
    const menuAgain = await screen.findByRole('group', { name: '订阅详情和操作' });
    await user.click(within(menuAgain).getByRole('button', { name: '删除' }));
    expect(await within(dialog).findByRole('heading', { name: '删除配置订阅' })).toBeInTheDocument();
    const cancelButton = within(dialog).getByRole('button', { name: '取消' });
    expect(cancelButton).toHaveFocus();
    expect(within(dialog).getByText(/完整配置链接和专属节点订阅将同时失效/)).toBeInTheDocument();
    await user.click(cancelButton);
    expect(
      await within(dialog).findByRole('button', {
        name: `「日常完整版」#${saved.shortId} 的详情和操作`,
      }),
    ).toHaveFocus();

    await user.click(
      within(dialog).getByRole('button', { name: `「日常完整版」#${saved.shortId} 的详情和操作` }),
    );
    await user.click(
      within(await screen.findByRole('group', { name: '订阅详情和操作' })).getByRole('button', {
        name: '删除',
      }),
    );
    await user.click(await within(dialog).findByRole('button', { name: '确认删除' }));
    expect(await within(dialog).findByRole('heading', { name: '新建配置订阅' })).toBeInTheDocument();
    expect(await screen.findByText(`已删除订阅「日常完整版」#${saved.shortId}`)).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(0);
  });

  it('已保存订阅的复制链接失败可重试同一地址，不新增记录', async () => {
    const { api, user } = await renderLoggedInApp();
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
    const created = await api.subscriptions.create(
      {
        name: '日常精简版',
        client: 'clash',
        template: { kind: 'stored', templateVersionId: 'tpl-clash-daily' },
        targetId: '主力线路',
        limit: 1,
      },
      'seed-request-2',
    );

    await user.click(screen.getByRole('button', { name: /配置订阅/ }));
    const dialog = await screen.findByRole('dialog', { name: /配置订阅/ });
    expect(await within(dialog).findByText('日常精简版')).toBeInTheDocument();

    const copyLabel = `复制「日常精简版」#${created.shortId} 的链接`;
    const copyButton = within(dialog).getByRole('button', { name: copyLabel });
    await user.click(copyButton);
    expect(await within(dialog).findByText('复制失败，重试')).toBeInTheDocument();
    expect(
      await screen.findByText(`${copyLabel}：复制失败，请重试`),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: `${copyLabel}，复制失败，请重试` }),
    ).toBeInTheDocument();

    const writeText = stubClipboard(async () => undefined);
    await user.click(
      within(dialog).getByRole('button', { name: `${copyLabel}，复制失败，请重试` }),
    );
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/config/cfg-1'),
    );
    expect(await within(dialog).findByText('✓ 已复制')).toBeInTheDocument();
    expect(await api.subscriptions.list()).toHaveLength(1);
  });
});
