import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  DEFAULT_REGION_LIMIT,
  type CarryOverReason,
  type RegionLimit,
  type SuspensionReason,
} from '@proxyhub/contracts';
import { errorMessage } from '../../api/errors.ts';
import { useFeedback } from '../../components/Feedback.tsx';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  LinkIcon,
  RefreshIcon,
  RocketIcon,
  SearchIcon,
} from '../../components/Icons.tsx';
import { LimitMenu } from '../../components/LimitMenu.tsx';
import { CopyButton } from '../../components/CopyButton.tsx';
import { useMediaQuery } from '../../lib/useMediaQuery.ts';
import { formatUtc8Time } from '../../lib/time.ts';
import type {
  HomeApi,
  HomeNode,
  HomeRegionData,
  HomeSnapshot,
  HomeSuspension,
} from './api.ts';
import { ExportDialog } from './ExportDialog.tsx';
import { FlagIcon } from './FlagIcon.tsx';
import { ManageLinksDialog } from './ManageLinksDialog.tsx';
import { ResultsDialog } from './ResultsDialog.tsx';

export interface HomeRegionProps {
  api: HomeApi;
  onOpenSources: () => void;
  onLimitChange?: (limit: RegionLimit) => void;
}

const CARRY_OVER_REASON_LABELS: Record<CarryOverReason, string> = {
  all_unknown: '本次范围内全部无法确认',
  interrupted: '整轮检测中断',
  pruned_mixed: '剔除明确落选项后沿用',
  out_of_scope: '未纳入本轮检测范围',
};

const SUSPENSION_REASON_LABELS: Record<SuspensionReason, string> = {
  revocation_unverified: '无法确认失效项已撤下',
  state_unverified: '分发状态待核对',
};

const notifiedResults = new Set<string>();

function shouldNotifyResult(taskId: string): boolean {
  const key = `proxyhub:home-result-notified:${taskId}`;
  try {
    if (window.sessionStorage.getItem(key) !== null) return false;
    window.sessionStorage.setItem(key, '1');
    return true;
  } catch {
    // 浏览器禁用存储时，仍在当前页面内去重。
    if (notifiedResults.has(taskId)) return false;
    notifiedResults.add(taskId);
    return true;
  }
}

function countSelected(regions: readonly HomeRegionData[], limit: RegionLimit): number {
  return regions.reduce((total, region) => total + Math.min(limit, region.nodes.length), 0);
}

function countOverLimit(regions: readonly HomeRegionData[], limit: RegionLimit): number {
  return regions.reduce((total, region) => total + Math.max(0, region.nodes.length - limit), 0);
}

function formatSourceNames(ids: readonly string[], names?: readonly string[]): string {
  if (names && names.length === ids.length) return names.join('、');
  return ids.length > 0 ? ids.join('、') : '未知来源';
}

function suspensionScopeText(suspension: HomeSuspension): string {
  if (suspension.scope.kind === 'all') return '全部分发';
  if (suspension.scope.kind === 'sources') {
    return `来源：${formatSourceNames(suspension.scope.sourceIds, suspension.sourceNames)}`;
  }
  const labels = suspension.resourceLabels?.length
    ? suspension.resourceLabels
    : suspension.scope.resourceIds;
  return `已发链接：${labels.join('、')}`;
}

/**
 * 首页/优选节点业务区域（PH17）。
 * 展示完整地区排名、检测明细与未入选原因；首页上限只更新个人偏好并结合当前排名刷新视图，
 * 不触发重新检测；提供快捷订阅复制、小火箭导出与二维码、管理链接弹窗。
 */
export function HomeRegion({ api, onOpenSources, onLimitChange }: HomeRegionProps) {
  const [snapshot, setSnapshot] = useState<HomeSnapshot | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [limit, setLimit] = useState<RegionLimit>(DEFAULT_REGION_LIMIT);
  const [resultsOpen, setResultsOpen] = useState(false);
  const [exportNode, setExportNode] = useState<HomeNode | null>(null);
  const [manageLinksOpen, setManageLinksOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const savedLimitRef = useRef<RegionLimit>(DEFAULT_REGION_LIMIT);
  const mountedRef = useRef(true);
  const onLimitChangeRef = useRef(onLimitChange);
  onLimitChangeRef.current = onLimitChange;
  const isMobile = useMediaQuery('(max-width: 725px)');
  const feedback = useFeedback();
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  const emptyTitleId = `${baseId}-empty-title`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      const data = await api.getSnapshot();
      if (!mountedRef.current) return;
      setSnapshot(data);
      setLimit(data.limit);
      savedLimitRef.current = data.limit;
      onLimitChangeRef.current?.(data.limit);
      setStatus('ready');
    } catch (caught) {
      if (!mountedRef.current) return;
      setLoadError(errorMessage(caught, '无法加载优选结果'));
      setStatus('error');
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!snapshot?.resultTaskId || snapshot.state === 'suspended') return;
    const { scope, stats, cacheRetest, limit } = snapshot;
    const messages: string[] = [];
    if (scope.kind === 'sources' && stats.checkedCount > 0) {
      const names = formatSourceNames(scope.sourceIds, scope.sourceNames);
      const selectedCount = countSelected(snapshot.regions, limit);
      messages.push(
        `本轮仅检测「${names}」${stats.checkedCount} 个节点；当前分发 ${selectedCount} 个节点（每个地区最多 ${limit} 个）。`,
      );
    }
    if (cacheRetest?.passed) {
      const names = formatSourceNames(cacheRetest.sourceIds, cacheRetest.sourceNames);
      const reason = cacheRetest.failedReason ? `（${cacheRetest.failedReason}）` : '';
      messages.push(`缓存复测通过：来源「${names}」拉取失败${reason}，本轮使用缓存清单重新检测，已产生新通过的节点。`);
    }
    if (messages.length > 0 && shouldNotifyResult(snapshot.resultTaskId)) {
      feedback.notify('info', messages.join(' '), cacheRetest?.passed ? 6000 : undefined);
    }
  }, [feedback, snapshot]);

  const handleLimitChange = useCallback(
    async (next: RegionLimit) => {
      if (next === savedLimitRef.current) return;
      const previous = savedLimitRef.current;
      setLimit(next);
      onLimitChangeRef.current?.(next);
      try {
        const persisted = await api.setLimit(next);
        savedLimitRef.current = persisted;
        if (persisted !== next) {
          setLimit(persisted);
          onLimitChangeRef.current?.(persisted);
        }
        const current = snapshot;
        const total = current ? countSelected(current.regions, persisted) : 0;
        feedback.notify('info', `每个地区最多 ${persisted} 个，当前共入选 ${total} 个节点`);
      } catch (caught) {
        savedLimitRef.current = previous;
        setLimit(previous);
        onLimitChangeRef.current?.(previous);
        feedback.notify('error', errorMessage(caught, '保存地区上限失败，已保留原值'));
      }
    },
    [api, feedback, snapshot],
  );

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const result = await api.requestRefresh();
      if (result.accepted) {
        feedback.notify('success', '已提交重新检测。检测完成前继续使用当前结果。');
      } else {
        feedback.notify('warning', '重新检测请求未被接受，请稍后重试。');
      }
    } catch (caught) {
      feedback.notify('error', errorMessage(caught, '提交重新检测失败，请稍后重试'));
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [api, feedback, refreshing]);

  if (status === 'loading') {
    return (
      <section className="home-region" aria-label="优选节点">
        <div className="state-card" role="status">
          正在加载优选结果…
        </div>
      </section>
    );
  }

  if (status === 'error') {
    return (
      <section className="home-region" aria-label="优选节点">
        <div className="state-card" role="alert">
          <p>无法加载优选结果：{loadError}</p>
          <button type="button" className="strong" onClick={() => void load()}>
            重试
          </button>
        </div>
      </section>
    );
  }

  if (!snapshot) return null;
  const { stats } = snapshot;
  const suspended = snapshot.state === 'suspended';
  const displayedRegions = suspended ? [] : snapshot.regions;
  const selectedRegions = displayedRegions.map((region) => ({
    region,
    nodes: region.nodes.slice(0, limit),
  }));
  const selectedCount = suspended ? 0 : countSelected(snapshot.regions, limit);
  const overLimit = suspended ? 0 : countOverLimit(snapshot.regions, limit);
  const hasNodes = !suspended && selectedCount > 0;

  const limitMenu = (
    <LimitMenu
      value={limit}
      onChange={(next) => void handleLimitChange(next)}
      buttonLabel={`每个地区最多 ${limit} 个`}
      className="home-limit"
      disabled={!hasNodes}
    />
  );

  const carryOverText = snapshot.carryOver
    ? `${formatSourceNames(snapshot.carryOver.sourceIds, snapshot.carryOver.sourceNames)}`
    : '';
  const carryOverReasons = snapshot.carryOver
    ? snapshot.carryOver.reasons.map((reason) => CARRY_OVER_REASON_LABELS[reason]).join('、')
    : '';

  let emptyTitle = '本轮没有节点入选';
  let emptyDescription = '本轮检测未产生可发布的节点，原始节点已保留。';
  let showDevicesNote = stats.checkedCount > 0;
  let sourceActionLabel = '管理订阅源';
  if (snapshot.state === 'unpublished') {
    showDevicesNote = false;
    if (snapshot.unpublishedReason === 'all_disabled') {
      emptyTitle = '所有订阅源已停用';
      emptyDescription = '请在「订阅源」中启用来源，系统会重新检测并发布可用节点。';
    } else if (snapshot.unpublishedReason === 'no_cache_failed') {
      emptyTitle = '订阅源拉取失败，暂无可用缓存';
      emptyDescription = '请检查订阅链接或更换来源后重试；原始来源记录仍会保留。';
      sourceActionLabel = '更换来源重试';
    } else if (stats.checkedCount === 0) {
      emptyTitle = '还没有订阅源';
      emptyDescription = '添加订阅源后，系统会自动检测节点能否打开 Gemini 并按地区展示结果。';
      sourceActionLabel = '添加订阅源';
    }
  } else if (snapshot.state === 'published_empty') {
    emptyTitle = '本轮没有节点入选';
    if (stats.checkedCount > 0 && stats.webRestrictedCount === stats.checkedCount) {
      emptyDescription = `${stats.checkedCount} 个节点均提示 Gemini 访问受限。`;
    } else if (stats.checkedCount > 0 && stats.latencyOverThresholdCount === stats.checkedCount) {
      emptyDescription = `${stats.checkedCount} 个节点延迟均超过阈值。`;
    } else if (stats.latencyOverThresholdCount > 0) {
      emptyDescription = `本轮检测的 ${stats.checkedCount} 个节点均未通过延迟预筛、Gemini 访问检测或排名资格检查。`;
    } else {
      emptyDescription = `本轮检测的 ${stats.checkedCount} 个节点均未通过 Gemini 访问检测或排名资格检查。`;
    }
  }

  return (
    <section className="home-region" aria-labelledby={headingId}>
      <div className="page-head">
        <div className="home-heading">
          <h1 id={headingId}>
            优选节点 <b aria-live="polite">{selectedCount}</b>
          </h1>
          <div className="summary">
            <button
              type="button"
              className="summary-button"
              onClick={() => setResultsOpen(true)}
              disabled={stats.checkedCount === 0}
              aria-haspopup="dialog"
            >
              <span>已检测 {stats.checkedCount} 个节点 · 查看明细</span>
              <ChevronRightIcon />
            </button>
            <span className="sep" aria-hidden="true" />
            <span>{displayedRegions.length} 个国家和地区</span>
          </div>
        </div>
        <div className="actions">
          {!isMobile ? limitMenu : null}
          <button
            type="button"
            className="strong"
            onClick={() => void handleRefresh()}
            disabled={refreshing || stats.checkedCount === 0}
            aria-busy={refreshing || undefined}
          >
            <RefreshIcon />
            {refreshing ? '提交中…' : '重新检测'}
          </button>
        </div>
      </div>

      {snapshot.carryOver && hasNodes && !suspended ? (
        <p className="carry-note" role="status">
          <strong>沿用旧结果</strong>：{snapshot.carryOver.count} 个节点；来源：{carryOverText}；最早确认时间：
          {formatUtc8Time(snapshot.carryOver.earliestConfirmedAt)}；原因：{carryOverReasons}。
        </p>
      ) : null}

      {suspended ? (
        <section className="empty-state suspension-state" aria-labelledby={emptyTitleId}>
          <SearchIcon className="empty-icon" />
          <h2 id={emptyTitleId}>分发已暂停</h2>
          <p className="empty-description">
            {snapshot.suspension?.message ?? '当前无法确认失效项已撤下，已暂停分发。'}
          </p>
          {snapshot.suspension ? (
            <dl className="suspension-detail">
              <div>
                <dt>影响范围</dt>
                <dd>{suspensionScopeText(snapshot.suspension)}</dd>
              </div>
              <div>
                <dt>暂停原因</dt>
                <dd>{SUSPENSION_REASON_LABELS[snapshot.suspension.reason]}</dd>
              </div>
              <div>
                <dt>开始时间</dt>
                <dd>{formatUtc8Time(snapshot.suspension.since)}</dd>
              </div>
            </dl>
          ) : null}
          <p className="empty-devices">
            暂停期间不推荐复制受影响链接，原始节点缓存已保留；请核对管理状态后再恢复分发。
          </p>
          <div className="empty-actions">
            {stats.checkedCount > 0 ? (
              <button type="button" onClick={() => setResultsOpen(true)}>
                查看检测结果
              </button>
            ) : null}
            <button type="button" onClick={onOpenSources}>
              管理订阅源
            </button>
          </div>
        </section>
      ) : hasNodes ? (
        <>
          <section className="feeds" aria-label="全部优选订阅">
            <div className="feed-heading">
              <strong className="feed-title">
                <LinkIcon />
                全部优选订阅
              </strong>
              {isMobile ? limitMenu : null}
            </div>
            <svg className="route" viewBox="0 0 400 68" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id="route-fade" x1="0" x2="1">
                  <stop stopColor="white" stopOpacity="0" />
                  <stop offset=".34" stopColor="#bcd2ff" />
                  <stop offset=".66" stopColor="#bcd2ff" />
                  <stop offset="1" stopColor="white" stopOpacity="0" />
                </linearGradient>
              </defs>
              <path
                stroke="url(#route-fade)"
                d="M0 15H117C148 15 140 34 167 34H400M0 34H400M0 53H79C110 53 104 34 132 34M185 34C213 34 204 12 234 12H400M212 34C235 34 230 53 260 53H400"
              />
              <g fill="white">
                <circle cx="117" cy="15" r="3" />
                <circle cx="79" cy="53" r="3" />
                <circle cx="260" cy="53" r="3" />
                <circle cx="234" cy="12" r="3" />
                <circle cx="185" cy="34" r="5" fill="#93b7ff" stroke="white" strokeWidth="2" />
              </g>
            </svg>
            <div className="feedactions">
              <CopyButton
                label="复制 Clash Provider"
                getText={() => api.getQuickLink('clash')}
                title="按当前地区上限取得 Clash Provider 快捷地址"
              />
              <CopyButton
                label="复制 QX Server Remote"
                getText={() => api.getQuickLink('qx')}
                title="按当前地区上限取得 QX Server Remote 快捷地址"
              />
              <button
                type="button"
                className="manage-links-button"
                aria-haspopup="dialog"
                onClick={() => setManageLinksOpen(true)}
              >
                管理链接
              </button>
            </div>
          </section>

          <div className="groups">
            {selectedRegions.map(({ region, nodes }) => {
              const excess = region.nodes.length - nodes.length;
              const reasons: Array<[string, number]> = [
                ['Gemini 访问受限', region.rejected.restricted],
                ['暂时无法确认', region.rejected.unknown],
                ['出口 IP 无法确认', region.rejected.egressUnverifiable ?? 0],
                ['出口 IP 发生变化', region.rejected.egressChanged],
                ['延迟检测失败', region.rejected.latencyFailed],
                ['延迟超过阈值', region.rejected.latencyOverThreshold ?? 0],
                ['转换异常', region.rejected.conversionError ?? 0],
                ['出口重复', region.rejected.duplicate],
                ['超出地区上限', excess],
              ];
              const rejectedTotal = reasons.reduce((sum, [, count]) => sum + count, 0);
              const currentCount = nodes.filter((node) => node.origin === 'current_round').length;
              const carriedCount = nodes.length - currentCount;
              const mixed = currentCount > 0 && carriedCount > 0;
              const regionTitleId = `${baseId}-region-${region.regionCode}`;
              return (
                <article key={region.regionCode} className="region-card" aria-labelledby={regionTitleId}>
                  <div className="region">
                    <h2 id={regionTitleId}>
                      <FlagIcon code={region.regionCode} />
                      {region.regionName} <span className="count">{nodes.length} 个出口</span>
                    </h2>
                    <span className="region-badges">
                      {currentCount > 0 ? (
                        <span className="ok">
                          {mixed ? `Gemini 可访问 ${currentCount} 个` : 'Gemini 可访问'}
                        </span>
                      ) : null}
                      {carriedCount > 0 ? (
                        <span className="carried-badge">
                          {mixed ? `上次通过 ${carriedCount} 个` : '上次通过'}
                        </span>
                      ) : null}
                    </span>
                  </div>
                  <table aria-label={`${region.regionName}入选节点`}>
                    <thead>
                      <tr>
                        <th scope="col">节点</th>
                        <th scope="col">出口 IP</th>
                        <th scope="col" aria-sort="ascending">
                          延迟 ↑
                        </th>
                        <th scope="col" aria-label="导出"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {nodes.map((node) => (
                        <tr
                          key={node.id}
                          className={node.origin === 'carried_over' ? 'carried-row' : undefined}
                        >
                          <td className="node-name" title={node.name}>
                            <span className="node-name-text">{node.name}</span>
                            {node.origin === 'carried_over' ? (
                              <small className="node-origin carried">
                                上次通过 {formatUtc8Time(node.confirmedAt)}
                              </small>
                            ) : mixed ? (
                              <small className="node-origin current">Gemini 可访问</small>
                            ) : null}
                          </td>
                          <td className="node-ip" title={node.egressIp}>
                            {node.egressIp}
                          </td>
                          <td className="node-latency">
                            <span>{node.latencyMs}</span> <small>ms</small>
                          </td>
                          <td className="node-action">
                            <button
                              type="button"
                              className="plain rocket"
                              title={
                                node.shadowrocketAvailable
                                  ? '用 Shadowrocket 导入此节点'
                                  : node.shadowrocketDisabledReason ?? '该节点不支持导出到 Shadowrocket'
                              }
                              aria-label={`将${node.name}导入 Shadowrocket`}
                              disabled={!node.shadowrocketAvailable}
                              onClick={() => setExportNode(node)}
                            >
                              <RocketIcon />
                              小火箭
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <details className="region-details">
                    <summary>
                      <span>查看 {rejectedTotal} 个未入选节点的原因</span>
                      <ChevronDownIcon />
                    </summary>
                    <p>
                      {rejectedTotal === 0 ? (
                        <span>本地区没有未入选节点</span>
                      ) : (
                        reasons
                          .filter(([, count]) => count > 0)
                          .map(([name, count]) => (
                            <span key={name}>
                              {name} {count} 个
                            </span>
                          ))
                      )}
                    </p>
                  </details>
                </article>
              );
            })}
          </div>
        </>
      ) : (
        <section className="empty-state" aria-labelledby={emptyTitleId}>
          <SearchIcon className="empty-icon" />
          <h2 id={emptyTitleId}>{emptyTitle}</h2>
          <p className="empty-description">{emptyDescription}</p>
          {showDevicesNote ? (
            <p className="empty-devices">原始节点已保留，设备上可能仍会显示之前导入的节点。</p>
          ) : null}
          <div className="empty-actions">
            {stats.checkedCount > 0 ? (
              <button type="button" onClick={() => setResultsOpen(true)}>
                查看检测结果
              </button>
            ) : null}
            <button type="button" onClick={onOpenSources}>
              {sourceActionLabel}
            </button>
          </div>
        </section>
      )}

      {resultsOpen ? (
        <ResultsDialog
          snapshot={snapshot}
          limit={limit}
          overLimit={overLimit}
          selectedCount={selectedCount}
          onClose={() => setResultsOpen(false)}
        />
      ) : null}

      {exportNode ? (
        <ExportDialog node={exportNode} api={api} onClose={() => setExportNode(null)} />
      ) : null}

      {manageLinksOpen ? (
        <ManageLinksDialog api={api} onClose={() => setManageLinksOpen(false)} />
      ) : null}
    </section>
  );
}
