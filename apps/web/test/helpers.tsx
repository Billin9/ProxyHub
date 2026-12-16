import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { App } from '../src/App.tsx';
import {
  DEFAULT_MOCK_PASSWORD,
  createMockApi,
  type MockApiOptions,
  type MockProxyHubApi,
} from '../src/api/index.ts';

export { DEFAULT_MOCK_PASSWORD };

export function stubClipboard(impl?: (text: string) => Promise<void>) {
  const writeText = vi.fn(impl ?? (async () => undefined));
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
    writable: true,
  });
  return writeText;
}

export function stubExecCommand(result: boolean) {
  const execCommand = vi.fn(() => result);
  Object.defineProperty(document, 'execCommand', {
    value: execCommand,
    configurable: true,
    writable: true,
  });
  return execCommand;
}

export function resetClipboard() {
  Object.defineProperty(navigator, 'clipboard', {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    delete (document as unknown as { execCommand?: unknown }).execCommand;
  } catch {
    // 忽略不可删除的情况
  }
}

export function renderApp(options: MockApiOptions = {}) {
  const api = createMockApi(options);
  const user = userEvent.setup();
  const utils = render(<App api={api} />);
  return { api, user, ...utils };
}

export async function loginAsAdmin(
  api: MockProxyHubApi,
  user: ReturnType<typeof userEvent.setup>,
  password: string = DEFAULT_MOCK_PASSWORD,
) {
  await screen.findByRole('heading', { name: '管理员登录' });
  if (password) {
    await user.type(screen.getByLabelText('管理密码'), password);
  }
  await user.click(screen.getByRole('button', { name: '登录' }));
}

export async function renderLoggedInApp(options: MockApiOptions = {}) {
  const context = renderApp(options);
  await loginAsAdmin(context.api, context.user);
  await screen.findByRole('heading', { name: /优选节点/ });
  return context;
}
