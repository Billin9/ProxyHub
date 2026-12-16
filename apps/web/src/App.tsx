import { useState } from 'react';
import { AuthGate } from './auth/AuthGate.tsx';
import { getDefaultApi } from './api/index.ts';
import type { ProxyHubApi } from './api/types.ts';
import { FeedbackProvider } from './components/Feedback.tsx';

export interface AppProps {
  /** 可注入测试或真实接口实现；默认使用同源 HTTP 接口，`?mock` 启用演示模拟接口。 */
  api?: ProxyHubApi;
}

export function App({ api }: AppProps) {
  const [resolvedApi] = useState<ProxyHubApi>(() => api ?? getDefaultApi());
  return (
    <FeedbackProvider>
      <AuthGate api={resolvedApi} />
    </FeedbackProvider>
  );
}
