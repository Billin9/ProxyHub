import { Brand } from '../components/Icons.tsx';

export function SessionCheckingScreen() {
  return (
    <main className="login-screen">
      <Brand />
      <section className="login-card gate-card" aria-labelledby="session-checking-title">
        <h1 id="session-checking-title">ProxyHub</h1>
        <p role="status" className="gate-status">
          正在检查登录状态…
        </p>
      </section>
    </main>
  );
}

export function UninitializedScreen({ onRetry, busy }: { onRetry: () => void; busy: boolean }) {
  return (
    <main className="login-screen">
      <Brand />
      <section className="login-card gate-card" aria-labelledby="uninitialized-title">
        <h1 id="uninitialized-title">ProxyHub 尚未初始化</h1>
        <p className="gate-text">
          尚未设置管理密码，管理功能暂不开放。请在宿主机通过 Docker
          交互式命令设置管理密码，完成后点击下方按钮重新检查。
        </p>
        <button type="button" className="strong" onClick={onRetry} disabled={busy}>
          {busy ? '正在检查…' : '重新检查'}
        </button>
      </section>
    </main>
  );
}

export function SessionErrorScreen({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <main className="login-screen">
      <Brand />
      <section className="login-card gate-card" aria-labelledby="session-error-title">
        <h1 id="session-error-title">无法连接 ProxyHub</h1>
        <p className="form-error" role="alert">
          {message}
        </p>
        <p className="gate-text">请确认服务已启动且网络可用，然后重试。</p>
        <button type="button" className="strong" onClick={onRetry}>
          重新检查
        </button>
      </section>
    </main>
  );
}
