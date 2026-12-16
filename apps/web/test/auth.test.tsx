import { act } from '@testing-library/react';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MOCK_PASSWORD, renderApp } from './helpers.tsx';

function expectNoManagementData() {
  expect(screen.queryByText('优选节点')).not.toBeInTheDocument();
  expect(screen.queryByText(/已检测 246 个节点/)).not.toBeInTheDocument();
  expect(screen.queryByText('全部优选订阅')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /订阅源/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /配置订阅/ })).not.toBeInTheDocument();
}

describe('登录页与认证流程', () => {
  it('未登录只显示管理密码登录表单，支持密码显隐与保持登录 30 天', async () => {
    const fixedNow = Date.parse('2026-12-17T00:00:00.000Z');
    const { api, user } = renderApp({ now: () => fixedNow });

    expect(await screen.findByRole('heading', { name: '管理员登录' })).toBeInTheDocument();
    expectNoManagementData();

    // 只输入管理密码：没有用户名或邮箱输入框
    const passwordInput = screen.getByLabelText('管理密码');
    expect(passwordInput).toHaveAttribute('type', 'password');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByLabelText('保持登录 30 天')).toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: '显示密码' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await user.click(toggle);
    expect(passwordInput).toHaveAttribute('type', 'text');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(toggle).toHaveAccessibleName('隐藏密码');
    await user.click(toggle);
    expect(passwordInput).toHaveAttribute('type', 'password');

    // 空密码给出可读错误并聚焦密码输入
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('请输入管理密码');
    expect(passwordInput).toHaveFocus();

    await user.type(passwordInput, DEFAULT_MOCK_PASSWORD);
    await user.click(screen.getByLabelText('保持登录 30 天'));
    await user.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByRole('heading', { name: /优选节点/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /订阅源/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /配置订阅/ })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '管理员登录' })).not.toBeInTheDocument();

    const session = await api.auth.getSession();
    expect(session.state).toBe('authenticated');
    if (session.state === 'authenticated') {
      expect(session.remember).toBe(true);
      expect(Date.parse(session.expiresAt ?? '') - fixedNow).toBe(30 * 24 * 60 * 60 * 1000);
    }

    // 页头不显示全局更新计划、上次成功时间或倒计时
    const header = document.querySelector('header');
    expect(header).not.toBeNull();
    expect(within(header as HTMLElement).queryByText(/每天 03:00/)).not.toBeInTheDocument();
    expect(within(header as HTMLElement).queryByText(/上次成功/)).not.toBeInTheDocument();
    expect(within(header as HTMLElement).queryByText(/重新检测|倒计时|自动更新/)).not.toBeInTheDocument();
  });

  it('密码错误给出提示，连续失败触发限流并可恢复', async () => {
    const { user } = renderApp({ auth: { maxLoginFailures: 3, rateLimitSeconds: 1 } });
    await screen.findByRole('heading', { name: '管理员登录' });
    const passwordInput = screen.getByLabelText('管理密码');

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await user.clear(passwordInput);
      await user.type(passwordInput, 'wrong-password');
      await user.click(screen.getByRole('button', { name: '登录' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('密码不正确，请重试。');
      expectNoManagementData();
    }

    await user.clear(passwordInput);
    await user.type(passwordInput, 'wrong-password');
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('登录尝试过于频繁，请在 1 秒后重试。');
    const submit = screen.getByRole('button', { name: /请稍后重试/ });
    expect(submit).toBeDisabled();
    expectNoManagementData();

    await waitFor(() => expect(screen.getByRole('button', { name: '登录' })).toBeEnabled(), {
      timeout: 2500,
    });
    await user.clear(passwordInput);
    await user.type(passwordInput, DEFAULT_MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('heading', { name: /优选节点/ })).toBeInTheDocument();
  });

  it('未初始化时不开放登录，重新检查后进入登录页', async () => {
    const { api, user } = renderApp({ auth: { initialSession: 'uninitialized' } });

    expect(await screen.findByRole('heading', { name: 'ProxyHub 尚未初始化' })).toBeInTheDocument();
    expect(screen.queryByLabelText('管理密码')).not.toBeInTheDocument();
    expectNoManagementData();

    api.mock.initialize('ready-password-1');
    await user.click(screen.getByRole('button', { name: '重新检查' }));
    expect(await screen.findByRole('heading', { name: '管理员登录' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('管理密码'), 'ready-password-1');
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('heading', { name: /优选节点/ })).toBeInTheDocument();
  });

  it('会话到期后只显示登录页和到期提示，不再保留管理数据', async () => {
    const { api, user } = renderApp({ auth: { initialSession: 'expired' } });
    expect(await screen.findByRole('heading', { name: '管理员登录' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('登录已过期，请重新登录。');
    expectNoManagementData();

    await user.type(screen.getByLabelText('管理密码'), DEFAULT_MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('heading', { name: /优选节点/ })).toBeInTheDocument();

    act(() => {
      api.mock.expireSession();
    });
    expect(await screen.findByRole('heading', { name: '管理员登录' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('登录已过期，请重新登录。');
    expectNoManagementData();
  });

  it('会话按到期时间自动返回登录页并提示到期', async () => {
    const { user } = renderApp({ auth: { sessionTtlMs: 80 } });
    await screen.findByRole('heading', { name: '管理员登录' });
    await user.type(screen.getByLabelText('管理密码'), DEFAULT_MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: '登录' }));
    await screen.findByRole('heading', { name: /优选节点/ });

    expect(
      await screen.findByRole('heading', { name: '管理员登录' }, { timeout: 2000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('登录已过期，请重新登录。');
    expectNoManagementData();
  });

  it('退出登录立即使会话失效并回到登录页', async () => {
    const { api, user } = renderApp();
    await screen.findByRole('heading', { name: '管理员登录' });
    await user.type(screen.getByLabelText('管理密码'), DEFAULT_MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: '登录' }));
    await screen.findByRole('heading', { name: /优选节点/ });

    await user.click(screen.getByRole('button', { name: '退出登录' }));
    expect(await screen.findByRole('heading', { name: '管理员登录' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('已退出登录。');
    expectNoManagementData();
    expect(await api.auth.getSession()).toEqual({ state: 'anonymous', reason: 'logged_out' });
  });

  it('修改密码需验证当前密码、校验长度边界，成功后需用新密码重新登录', async () => {
    const { api, user } = renderApp();
    await screen.findByRole('heading', { name: '管理员登录' });
    await user.type(screen.getByLabelText('管理密码'), DEFAULT_MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: '登录' }));
    await screen.findByRole('heading', { name: /优选节点/ });

    const openButton = screen.getByRole('button', { name: '修改密码' });
    await user.click(openButton);
    const dialog = await screen.findByRole('dialog', { name: '修改管理密码' });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByTestId('app-shell')).toHaveAttribute('inert');

    const current = within(dialog).getByLabelText('当前密码');
    const next = within(dialog).getByLabelText('新密码');
    const confirm = within(dialog).getByLabelText('确认新密码');
    expect(current).toHaveFocus();

    // 空提交：当前密码与长度校验
    await user.click(within(dialog).getByRole('button', { name: '保存新密码' }));
    expect(within(dialog).getByText('请输入当前密码')).toBeInTheDocument();
    expect(within(dialog).getByText('新密码至少需要 8 个字符')).toBeInTheDocument();
    expect(current).toHaveFocus();

    // 当前密码错误
    await user.type(current, 'wrong-current');
    await user.type(next, 'new-password-1');
    await user.type(confirm, 'new-password-1');
    await user.click(within(dialog).getByRole('button', { name: '保存新密码' }));
    expect(await within(dialog).findByText('当前密码不正确')).toBeInTheDocument();
    expect(current).toHaveFocus();

    // 长度边界与两次不一致
    await user.clear(current);
    await user.type(current, DEFAULT_MOCK_PASSWORD);
    const longPassword = '1234567890'.repeat(12) + '123456789';
    expect(longPassword).toHaveLength(129);
    await user.clear(next);
    await user.type(next, longPassword);
    expect(next).toHaveValue(longPassword);
    await user.clear(confirm);
    await user.type(confirm, 'different');
    await user.click(within(dialog).getByRole('button', { name: '保存新密码' }));
    expect(within(dialog).getByText('新密码不能超过 128 个字符')).toBeInTheDocument();

    await user.clear(next);
    await user.type(next, '12345678');
    await user.clear(confirm);
    await user.type(confirm, '12345679');
    await user.click(within(dialog).getByRole('button', { name: '保存新密码' }));
    expect(within(dialog).getByText('两次输入的新密码不一致')).toBeInTheDocument();

    await user.clear(confirm);
    await user.type(confirm, '12345678');
    await user.click(within(dialog).getByRole('button', { name: '保存新密码' }));

    // 改密后所有会话失效：回到登录页并提示用新密码重新登录
    expect(await screen.findByRole('heading', { name: '管理员登录' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('密码已修改，请使用新密码重新登录。');
    expectNoManagementData();
    expect(await api.auth.getSession()).toEqual({ state: 'anonymous', reason: 'password_changed' });

    await user.type(screen.getByLabelText('管理密码'), DEFAULT_MOCK_PASSWORD);
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('密码不正确，请重试。');

    await user.type(screen.getByLabelText('管理密码'), '12345678');
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('heading', { name: /优选节点/ })).toBeInTheDocument();
  });
});
