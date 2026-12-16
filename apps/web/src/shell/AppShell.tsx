import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_REGION_LIMIT, type RegionLimit } from '@proxyhub/contracts';
import { errorMessage } from '../api/errors.ts';
import type { ProxyHubApi } from '../api/types.ts';
import { ChangePasswordDialog } from '../auth/ChangePasswordDialog.tsx';
import { useFeedback } from '../components/Feedback.tsx';
import {
  Brand,
  DocIcon,
  KeyIcon,
  LayersIcon,
  LogoutIcon,
} from '../components/Icons.tsx';
import { useModalLayerCount } from '../components/LayerStack.ts';
import { HomeRegion } from '../regions/home/index.ts';
import { SourcesRegion } from '../regions/sources/index.ts';
import { SubscriptionsRegion } from '../regions/subscriptions/index.ts';

export interface AppShellProps {
  api: ProxyHubApi;
  onLoggedOut: () => void;
  onPasswordChanged: () => void;
}

/**
 * 登录后的管理页面框架：页头保留订阅源与配置订阅入口，不显示全局更新计划、
 * 上次成功时间或倒计时。三个业务区域通过独立组件接入。
 */
export function AppShell({ api, onLoggedOut, onPasswordChanged }: AppShellProps) {
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [subscriptionsOpen, setSubscriptionsOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [sourceCount, setSourceCount] = useState<number | null>(null);
  const [homeLimit, setHomeLimit] = useState<RegionLimit>(DEFAULT_REGION_LIMIT);
  const feedback = useFeedback();
  const modalCount = useModalLayerCount();
  const backgroundHidden = modalCount > 0;

  useEffect(() => {
    let cancelled = false;
    api.sources
      .list()
      .then((sources) => {
        if (!cancelled) setSourceCount(sources.length);
      })
      .catch(() => {
        if (!cancelled) setSourceCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [api.sources]);

  const handleLogout = useCallback(async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await api.auth.logout();
      onLoggedOut();
    } catch (caught) {
      setLoggingOut(false);
      feedback.notify('error', errorMessage(caught, '退出登录失败，请检查网络后重试'));
    }
  }, [api.auth, feedback, loggingOut, onLoggedOut]);

  const handlePasswordChanged = useCallback(() => {
    setPasswordOpen(false);
    onPasswordChanged();
  }, [onPasswordChanged]);

  return (
    <>
      <div
        className="app-shell"
        data-testid="app-shell"
        inert={backgroundHidden ? true : undefined}
        aria-hidden={backgroundHidden ? true : undefined}
      >
        <header className="app-header">
          <div className="bar">
            <Brand />
            <nav aria-label="主导航">
              <button
                type="button"
                className="nav-button"
                onClick={() => setSourcesOpen(true)}
                aria-haspopup="dialog"
                aria-label={sourceCount !== null ? `订阅源 ${sourceCount} 个` : '订阅源'}
              >
                <LayersIcon />
                <span>
                  订阅源
                  {sourceCount !== null ? <span className="source-total">{sourceCount}</span> : null}
                </span>
              </button>
              <button
                type="button"
                className="nav-button"
                onClick={() => setSubscriptionsOpen(true)}
                aria-haspopup="dialog"
              >
                <DocIcon />
                配置订阅
              </button>
              <button
                type="button"
                className="plain change-password"
                onClick={() => setPasswordOpen(true)}
                aria-label="修改密码"
                title="修改密码"
                aria-haspopup="dialog"
              >
                <KeyIcon />
                <span className="btn-label">修改密码</span>
              </button>
              <button
                type="button"
                className="plain logout"
                onClick={() => void handleLogout()}
                aria-label={loggingOut ? '正在退出登录' : '退出登录'}
                title="退出登录"
                disabled={loggingOut}
              >
                <LogoutIcon />
              </button>
            </nav>
          </div>
        </header>
        <main className="app-main">
          {/* 订阅源清空或重新出现时重新读取首页快照，确保删除最后一源后不再显示旧节点 */}
          <HomeRegion
            key={sourceCount === 0 ? 'no-sources' : 'has-sources'}
            api={api.home}
            onOpenSources={() => setSourcesOpen(true)}
            onLimitChange={setHomeLimit}
          />
        </main>
        <footer className="app-footer">
          <span>同一出口仅保留延迟最低的节点</span>
        </footer>
      </div>
      <SourcesRegion
        open={sourcesOpen}
        onClose={() => setSourcesOpen(false)}
        api={api.sources}
        onSourceCountChange={setSourceCount}
      />
      <SubscriptionsRegion
        open={subscriptionsOpen}
        onClose={() => setSubscriptionsOpen(false)}
        api={api.subscriptions}
        defaultLimit={homeLimit}
      />
      {passwordOpen ? (
        <ChangePasswordDialog
          api={api.auth}
          onClose={() => setPasswordOpen(false)}
          onChanged={handlePasswordChanged}
        />
      ) : null}
    </>
  );
}
