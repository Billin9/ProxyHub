import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiRequestError, isApiRequestError } from '../api/errors.ts';
import type { AuthenticatedSession, AuthApi } from '../api/types.ts';
import { Brand } from '../components/Icons.tsx';
import { PasswordField } from '../components/PasswordField.tsx';

export interface LoginNotice {
  kind: 'info' | 'warning';
  message: string;
}

interface LoginScreenProps {
  api: AuthApi;
  notice: LoginNotice | null;
  onAuthenticated: (session: AuthenticatedSession) => void;
}

type LoginError =
  | { kind: 'validation'; message: string }
  | { kind: 'credentials'; message: string }
  | { kind: 'network'; message: string }
  | { kind: 'rate_limited'; message: string };

/**
 * 管理员登录页：只输入管理密码，支持显隐切换和保持登录 30 天。
 * 分别处理密码错误、连续失败限流、网络失败与外部会话到期提示。
 */
export function LoginScreen({ api, notice, onAuthenticated }: LoginScreenProps) {
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<LoginError | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<number | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const [focusToken, setFocusToken] = useState(0);
  const passwordRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const errorId = useId();
  const rememberId = useId();

  useEffect(() => {
    mountedRef.current = true;
    passwordRef.current?.focus();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (pending || focusToken === 0) return;
    passwordRef.current?.focus();
  }, [focusToken, pending]);

  useEffect(() => {
    if (cooldownUntil === null) return undefined;
    const update = () => setClock(Date.now());
    update();
    const interval = setInterval(update, 500);
    const remaining = Math.max(0, cooldownUntil - Date.now());
    const timeout = setTimeout(() => {
      setCooldownUntil(null);
      setError((current) => (current?.kind === 'rate_limited' ? null : current));
    }, remaining + 5);
    return () => {
      clearInterval(interval);
      clearTimeout(timeout);
    };
  }, [cooldownUntil]);

  const remainingSeconds =
    cooldownUntil === null ? 0 : Math.max(0, Math.ceil((cooldownUntil - clock) / 1000));
  const cooldownActive = cooldownUntil !== null && remainingSeconds > 0;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || cooldownActive) return;
    if (password.length === 0) {
      setError({ kind: 'validation', message: '请输入管理密码' });
      setFocusToken((current) => current + 1);
      return;
    }

    setPending(true);
    setError(null);
    try {
      const session = await api.login({ password, remember });
      if (!mountedRef.current) return;
      onAuthenticated(session);
    } catch (caught) {
      if (!mountedRef.current) return;
      if (caught instanceof ApiRequestError && caught.code === 'RATE_LIMITED') {
        const seconds = caught.retryAfterSeconds ?? 0;
        if (seconds > 0) {
          const until = Date.now() + seconds * 1000;
          setClock(Date.now());
          setCooldownUntil(until);
          setError({
            kind: 'rate_limited',
            message: caught.message || `登录尝试过于频繁，请在 ${seconds} 秒后重试。`,
          });
        } else {
          setError({
            kind: 'rate_limited',
            message: caught.message || '登录尝试过于频繁，请稍后重试。',
          });
        }
      } else if (isApiRequestError(caught) && caught.code === 'UNAUTHORIZED') {
        setPassword('');
        setError({ kind: 'credentials', message: '密码不正确，请重试。' });
        setFocusToken((current) => current + 1);
      } else if (isApiRequestError(caught) && caught.code === 'INVALID_REQUEST') {
        setError({ kind: 'validation', message: caught.message || '请输入有效的管理密码' });
      } else {
        setError({ kind: 'network', message: '无法连接服务器，请检查网络后重试。' });
      }
    } finally {
      if (mountedRef.current) setPending(false);
    }
  };

  let errorText: string | null = null;
  if (error) {
    if (error.kind === 'rate_limited' && cooldownActive) {
      errorText = `登录尝试过于频繁，请在 ${remainingSeconds} 秒后重试。`;
    } else {
      errorText = error.message;
    }
  }
  const fieldInvalid = error !== null && (error.kind === 'validation' || error.kind === 'credentials');
  const describedBy = errorText ? errorId : undefined;

  let submitLabel = '登录';
  if (pending) submitLabel = '正在登录…';
  else if (cooldownActive) submitLabel = `请稍后重试（${remainingSeconds} 秒）`;

  return (
    <main className="login-screen">
      <Brand />
      <form
        className="login-card"
        noValidate
        autoComplete="off"
        aria-labelledby="login-title"
        aria-busy={pending || undefined}
        onSubmit={(event) => void handleSubmit(event)}
      >
        <h1 id="login-title">管理员登录</h1>
        {notice ? (
          <p className={`login-notice login-notice-${notice.kind}`} role="status">
            {notice.message}
          </p>
        ) : null}
        <PasswordField
          id="admin-password"
          label="管理密码"
          value={password}
          onChange={setPassword}
          inputRef={passwordRef}
          autoComplete="current-password"
          describedBy={describedBy}
          invalid={fieldInvalid}
          disabled={pending}
          placeholder="请输入管理密码"
        />
        {errorText ? (
          <p id={errorId} className="form-error" role="alert">
            {errorText}
          </p>
        ) : null}
        <label className="checkline" htmlFor={rememberId}>
          <input
            id={rememberId}
            type="checkbox"
            checked={remember}
            onChange={(event) => setRemember(event.target.checked)}
            disabled={pending}
          />
          保持登录 30 天
        </label>
        <button type="submit" className="strong login-submit" disabled={pending || cooldownActive}>
          {submitLabel}
        </button>
      </form>
      <p className="login-footnote">仅管理员可访问；登录后可管理订阅源与配置订阅。</p>
    </main>
  );
}
