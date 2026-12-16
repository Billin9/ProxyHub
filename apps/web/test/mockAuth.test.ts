import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../src/api/errors.ts';
import { createMockApi, DEFAULT_MOCK_PASSWORD } from '../src/api/index.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
});

describe('模拟认证接口', () => {
  it('保持登录从登录起最长保留 30 天，不勾选使用短期会话', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T00:00:00.000Z'));
    const api = createMockApi();

    const remembered = await api.auth.login({ password: DEFAULT_MOCK_PASSWORD, remember: true });
    expect(remembered.remember).toBe(true);
    expect(Date.parse(remembered.expiresAt ?? '')).toBe(Date.now() + 30 * DAY_MS);
    expect((await api.auth.getSession()).state).toBe('authenticated');

    await api.auth.logout();
    expect(await api.auth.getSession()).toEqual({ state: 'anonymous', reason: 'logged_out' });

    const sessionOnly = await api.auth.login({ password: DEFAULT_MOCK_PASSWORD, remember: false });
    expect(sessionOnly.remember).toBe(false);
    expect(Date.parse(sessionOnly.expiresAt ?? '')).toBeLessThan(Date.now() + 30 * DAY_MS);
    expect(Date.parse(sessionOnly.expiresAt ?? '')).toBeGreaterThan(Date.now());
  });

  it('30 天边界前保持登录，超过后会话到期并通知订阅者', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T00:00:00.000Z'));
    const api = createMockApi();
    const events: string[] = [];
    api.auth.subscribeSession?.((status) => events.push(status.state));

    await api.auth.login({ password: DEFAULT_MOCK_PASSWORD, remember: true });
    vi.advanceTimersByTime(30 * DAY_MS - 1);
    expect((await api.auth.getSession()).state).toBe('authenticated');

    vi.advanceTimersByTime(2);
    expect(await api.auth.getSession()).toEqual({ state: 'anonymous', reason: 'expired' });
    expect(events).toContain('anonymous');
  });

  it('连续失败达到阈值后限流，冷却后可再次尝试', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T00:00:00.000Z'));
    const api = createMockApi({ auth: { maxLoginFailures: 3, rateLimitSeconds: 30 } });

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await expect(
        api.auth.login({ password: 'wrong-password', remember: false }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
    }
    try {
      await api.auth.login({ password: 'wrong-password', remember: false });
      expect.unreachable('应当返回限流错误');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiRequestError);
      expect((error as ApiRequestError).code).toBe('RATE_LIMITED');
      expect((error as ApiRequestError).status).toBe(429);
      expect((error as ApiRequestError).retryAfterSeconds).toBe(30);
    }
    expect(api.mock.isRateLimited()).toBe(true);
    await expect(
      api.auth.login({ password: DEFAULT_MOCK_PASSWORD, remember: false }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });

    vi.advanceTimersByTime(30_000);
    expect(api.mock.isRateLimited()).toBe(false);
    await expect(
      api.auth.login({ password: DEFAULT_MOCK_PASSWORD, remember: false }),
    ).resolves.toMatchObject({ state: 'authenticated', remember: false });
  });

  it('改密需验证当前密码，成功后旧会话全部失效且新密码生效', async () => {
    const api = createMockApi();
    await api.auth.login({ password: DEFAULT_MOCK_PASSWORD, remember: true });
    await expect(
      api.auth.changePassword({ currentPassword: 'not-current', newPassword: 'new-password-1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      api.auth.changePassword({ currentPassword: DEFAULT_MOCK_PASSWORD, newPassword: 'short' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      api.auth.changePassword({
        currentPassword: DEFAULT_MOCK_PASSWORD,
        newPassword: DEFAULT_MOCK_PASSWORD,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    const events: string[] = [];
    api.auth.subscribeSession?.((status) => events.push(status.state));
    await api.auth.changePassword({
      currentPassword: DEFAULT_MOCK_PASSWORD,
      newPassword: 'new-password-1',
    });
    expect(await api.auth.getSession()).toEqual({ state: 'anonymous', reason: 'password_changed' });
    expect(events.at(-1)).toBe('anonymous');
    await expect(
      api.auth.login({ password: DEFAULT_MOCK_PASSWORD, remember: false }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      api.auth.login({ password: 'new-password-1', remember: false }),
    ).resolves.toMatchObject({ state: 'authenticated' });
  });

  it('未初始化时不能登录，初始化后恢复正常流程', async () => {
    const api = createMockApi({ auth: { initialSession: 'uninitialized' } });
    expect(await api.auth.getSession()).toEqual({ state: 'uninitialized' });
    await expect(
      api.auth.login({ password: DEFAULT_MOCK_PASSWORD, remember: false }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    api.mock.initialize('initial-password');
    expect(await api.auth.getSession()).toEqual({ state: 'anonymous', reason: 'initial' });
    await expect(
      api.auth.login({ password: 'initial-password', remember: false }),
    ).resolves.toMatchObject({ state: 'authenticated' });
  });
});
