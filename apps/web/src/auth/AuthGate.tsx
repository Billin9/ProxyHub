import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from '../api/errors.ts';
import type {
  AnonymousReason,
  AuthenticatedSession,
  ProxyHubApi,
  SessionStatus,
} from '../api/types.ts';
import { AppShell } from '../shell/AppShell.tsx';
import {
  SessionCheckingScreen,
  SessionErrorScreen,
  UninitializedScreen,
} from './GateScreens.tsx';
import { LoginScreen, type LoginNotice } from './LoginScreen.tsx';

type GateState =
  | { kind: 'checking' }
  | { kind: 'error'; message: string }
  | { kind: 'uninitialized' }
  | { kind: 'anonymous'; notice: LoginNotice | null }
  | { kind: 'authenticated'; session: AuthenticatedSession };

function noticeForReason(reason: AnonymousReason | undefined): LoginNotice | null {
  switch (reason) {
    case 'expired':
      return { kind: 'warning', message: '登录已过期，请重新登录。' };
    case 'logged_out':
      return { kind: 'info', message: '已退出登录。' };
    case 'password_changed':
      return { kind: 'info', message: '密码已修改，请使用新密码重新登录。' };
    default:
      return null;
  }
}

/**
 * 会话门禁：只有服务端确认已登录后才渲染管理页面；未登录、未初始化、
 * 会话到期或退出时只显示登录/引导界面，不保留任何管理数据。
 */
export function AuthGate({ api }: { api: ProxyHubApi }) {
  const [state, setState] = useState<GateState>({ kind: 'checking' });
  const [retrying, setRetrying] = useState(false);
  const activeRef = useRef(true);

  const applyStatus = useCallback((status: SessionStatus) => {
    if (status.state === 'uninitialized') {
      setState({ kind: 'uninitialized' });
    } else if (status.state === 'anonymous') {
      setState({ kind: 'anonymous', notice: noticeForReason(status.reason) });
    } else {
      setState({ kind: 'authenticated', session: status });
    }
  }, []);

  const checkSession = useCallback(async () => {
    setRetrying(true);
    try {
      const status = await api.auth.getSession();
      if (activeRef.current) applyStatus(status);
    } catch (caught) {
      if (activeRef.current) {
        setState({ kind: 'error', message: errorMessage(caught, '无法连接服务器') });
      }
    } finally {
      if (activeRef.current) setRetrying(false);
    }
  }, [api, applyStatus]);

  useEffect(() => {
    activeRef.current = true;
    let cancelled = false;
    api.auth
      .getSession()
      .then((status) => {
        if (!cancelled) applyStatus(status);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setState({ kind: 'error', message: errorMessage(caught, '无法连接服务器') });
        }
      });
    const unsubscribe = api.auth.subscribeSession?.((status) => {
      if (!cancelled) applyStatus(status);
    });
    return () => {
      cancelled = true;
      activeRef.current = false;
      unsubscribe?.();
    };
  }, [api, applyStatus]);

  const handleLoggedOut = useCallback(() => {
    applyStatus({ state: 'anonymous', reason: 'logged_out' });
  }, [applyStatus]);

  const handlePasswordChanged = useCallback(() => {
    applyStatus({ state: 'anonymous', reason: 'password_changed' });
  }, [applyStatus]);

  if (state.kind === 'checking') {
    return <SessionCheckingScreen />;
  }
  if (state.kind === 'error') {
    return <SessionErrorScreen message={state.message} onRetry={() => void checkSession()} />;
  }
  if (state.kind === 'uninitialized') {
    return <UninitializedScreen onRetry={() => void checkSession()} busy={retrying} />;
  }
  if (state.kind === 'anonymous') {
    return (
      <LoginScreen
        api={api.auth}
        notice={state.notice}
        onAuthenticated={(session) => setState({ kind: 'authenticated', session })}
      />
    );
  }
  return (
    <>
      <AppShell
        key={state.session.expiresAt ?? 'active-session'}
        api={api}
        onLoggedOut={handleLoggedOut}
        onPasswordChanged={handlePasswordChanged}
      />
    </>
  );
}
