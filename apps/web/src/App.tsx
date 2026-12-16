import { useEffect, useState } from 'react';
import type { ApiResponse, HealthData, SampleData } from '@proxyhub/contracts';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; health: HealthData; sample: SampleData }
  | { kind: 'error'; message: string };

async function getData<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  let body: ApiResponse<T> | null = null;
  try {
    body = (await response.json()) as ApiResponse<T>;
  } catch {
    body = null;
  }
  if (!response.ok || body === null || !('data' in body)) {
    const message =
      body !== null && 'error' in body ? body.error.message : `请求失败（HTTP ${response.status}）`;
    throw new Error(message);
  }
  return body.data;
}

export function App() {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    Promise.all([getData<HealthData>('/api/health'), getData<SampleData>('/api/sample')])
      .then(([health, sample]) => {
        if (!cancelled) setState({ kind: 'ready', health, sample });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({
            kind: 'error',
            message: error instanceof Error ? error.message : '无法连接后端',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="shell">
      <header className="header">
        <p className="eyebrow">ProxyHub · 工程骨架</p>
        <h1>ProxyHub</h1>
        <p className="lead">前后端骨架与接口约定已就绪，完整管理界面将在后续任务实现。</p>
      </header>

      <section className="card" aria-labelledby="status-title">
        <h2 id="status-title">服务状态</h2>
        {state.kind === 'loading' && <p role="status">正在读取示例接口…</p>}
        {state.kind === 'error' && (
          <p role="alert" className="error">
            无法连接后端：{state.message}
          </p>
        )}
        {state.kind === 'ready' && (
          <p role="status" className="ok">
            后端已连接 · 契约版本 {state.health.contractVersion} · 服务版本{' '}
            {state.health.version}
          </p>
        )}
      </section>

      {state.kind === 'ready' && (
        <section className="card" aria-labelledby="states-title">
          <h2 id="states-title">分发状态示例（来自示例接口）</h2>
          <ul className="states">
            {state.sample.distributionExamples.map((example) => (
              <li key={example.key}>
                <div className="state-head">
                  <strong>{example.label}</strong>
                  <span className="count">
                    上限 {example.limit} · 入选 {example.selectedCount}
                  </span>
                </div>
                <p>{example.description}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
