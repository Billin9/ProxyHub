import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderLoggedInApp } from './helpers.tsx';

describe('弹窗层级、焦点与键盘交互', () => {
  it('弹窗打开时背景 inert、焦点限制在弹窗内，Esc 关闭后焦点返回入口', async () => {
    const { user } = await renderLoggedInApp();
    const trigger = screen.getByRole('button', { name: /订阅源/ });
    const backgroundButton = screen.getByRole('button', { name: /配置订阅/ });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '订阅源' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const shell = screen.getByTestId('app-shell');
    expect(shell).toHaveAttribute('inert');
    expect(shell).toHaveAttribute('aria-hidden', 'true');

    // 初始焦点在弹窗内的「添加订阅」
    const addButton = within(dialog).getByRole('button', { name: /添加订阅/ });
    expect(addButton).toHaveFocus();
    expect(await within(dialog).findByText('常用线路')).toBeInTheDocument();

    // 背景元素即使被程序聚焦也会被拉回弹窗
    backgroundButton.focus();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);

    // Tab 在首尾之间循环
    const lastRemove = within(dialog).getByRole('button', { name: '删除 旅行线路' });
    lastRemove.focus();
    await user.tab();
    expect(addButton).toHaveFocus();
    await user.tab({ shift: true });
    expect(lastRemove).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(shell).not.toHaveAttribute('inert');
    expect(shell).not.toHaveAttribute('aria-hidden');
  });

  it('嵌套菜单先关闭、弹窗后关闭：Esc 逐层关闭并逐层返回焦点', async () => {
    const { user } = await renderLoggedInApp();
    const trigger = screen.getByRole('button', { name: /配置订阅/ });
    await user.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: /配置订阅/ });
    expect(await within(dialog).findByRole('heading', { name: '新建配置订阅' })).toBeInTheDocument();
    const nameInput = within(dialog).getByLabelText('订阅名称');
    expect(nameInput).toHaveFocus();

    const limitButton = within(dialog).getByRole('button', { name: '每个地区最多 5 个' });
    await user.click(limitButton);
    const menu = await screen.findByRole('group', { name: '每个地区最多保留的出口数' });
    expect(within(menu).getByRole('button', { name: '每个地区 5 个' })).toHaveFocus();
    expect(limitButton).toHaveAttribute('aria-expanded', 'true');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: '每个地区最多保留的出口数' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /配置订阅/ })).toBeInTheDocument();
    expect(limitButton).toHaveFocus();
    expect(limitButton).toHaveAttribute('aria-expanded', 'false');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('订阅详情菜单参与 Esc 层级，关闭后焦点返回「…」按钮', async () => {
    const { api, user } = await renderLoggedInApp();
    const seeded = await api.subscriptions.create(
      {
        name: '日常精简版',
        client: 'clash',
        template: { kind: 'stored', templateVersionId: 'tpl-clash-daily' },
        targetId: '主力线路',
        limit: 5,
      },
      'seed-request-1',
    );

    const trigger = screen.getByRole('button', { name: /配置订阅/ });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: /配置订阅/ });
    expect(await within(dialog).findByText('日常精简版')).toBeInTheDocument();

    const moreButton = within(dialog).getByRole('button', {
      name: `「日常精简版」#${seeded.shortId} 的详情和操作`,
    });
    await user.click(moreButton);
    const menu = await screen.findByRole('group', { name: '订阅详情和操作' });
    expect(within(menu).getByRole('button', { name: '重命名' })).toHaveFocus();
    expect(within(menu).getByText(/短编号 #/)).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: '订阅详情和操作' })).not.toBeInTheDocument();
    expect(moreButton).toHaveFocus();
    expect(screen.getByRole('dialog', { name: /配置订阅/ })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('修改密码弹窗的 Esc 关闭返回页头入口，取消不保存', async () => {
    const { user } = await renderLoggedInApp();
    const trigger = screen.getByRole('button', { name: '修改密码' });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: '修改管理密码' });
    expect(within(dialog).getByLabelText('当前密码')).toHaveFocus();
    await user.type(within(dialog).getByLabelText('当前密码'), 'draft');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    const reopened = await screen.findByRole('dialog', { name: '修改管理密码' });
    expect(within(reopened).getByLabelText('当前密码')).toHaveValue('');
    await user.click(within(reopened).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
