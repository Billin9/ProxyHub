import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { DEFAULT_REGION_LIMIT, type RegionLimit } from '@proxyhub/contracts';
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
import { Dialog } from '../../components/Dialog.tsx';
import { useMediaQuery } from '../../lib/useMediaQuery.ts';
import type { HomeApi, HomeNode, HomeRegionData, HomeSnapshot } from './api.ts';
import { FlagIcon } from './FlagIcon.tsx';

export interface HomeRegionProps {
  api: HomeApi;
  onOpenSources: () => void;
  onLimitChange?: (limit: RegionLimit) => void;
}

function countSelected(regions: readonly HomeRegionData[], limit: RegionLimit): number {
  return regions.reduce((total, region) => total + Math.min(limit, region.nodes.length), 0);
}

function countOverLimit(regions: readonly HomeRegionData[], limit: RegionLimit): number {
  return regions.reduce((total, region) => total + Math.max(0, region.nodes.length - limit), 0);
}

/**
 * 首页/优选节点业务区域（PH17 接续）。
 * 本文件用模拟接口呈现草图中的结构、双列/单列布局与公共交互；
 * 真实数据、发布状态与链接签发逻辑由 PH17 在保持 HomeApi / 交互边界的前提下接入。
 */
export function HomeRegion({ api, onOpenSources, onLimitChange }: HomeRegionProps) {
  const [snapshot, setSnapshot] = useState<HomeSnapshot | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [limit, setLimit] = useState<RegionLimit>(DEFAULT_REGION_LIMIT);
  const [resultsOpen, setResultsOpen] = useState(false);
  const [exportNode, setExportNode] = useState<HomeNode | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const savedLimitRef = useRef<RegionLimit>(DEFAULT_REGION_LIMIT);
  const onLimitChangeRef = useRef(onLimitChange);
  onLimitChangeRef.current = onLimitChange;
  const isMobile = useMediaQuery('(max-width: 725px)');
  const feedback = useFeedback();
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  const emptyTitleId = `${baseId}-empty-title`;

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      const data = await api.getSnapshot();
      setSnapshot(data);
      setLimit(data.limit);
      savedLimitRef.current = data.limit;
      onLimitChangeRef.current?.(data.limit);
      setStatus('ready');
    } catch (caught) {
      setLoadError(errorMessage(caught, '无法加载优选结果'));
      setStatus('error');
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleLimitChange = useCallback(
    async (next: RegionLimit) => {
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
        const previous = savedLimitRef.current;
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
        feedback.notify('success', '已提交重新检测（模拟）。检测完成前继续使用当前结果。');
      } else {
        feedback.notify('warning', '重新检测请求未被接受，请稍后重试。');
      }
    } catch (caught) {
      feedback.notify('error', errorMessage(caught, '提交重新检测失败，请稍后重试'));
    } finally {
      setRefreshing(false);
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
  const { stats, regions } = snapshot;
  const selectedRegions = regions.map((region) => ({
    region,
    nodes: region.nodes.slice(0, limit),
  }));
  const selectedCount = countSelected(regions, limit);
  const overLimit = countOverLimit(regions, limit);
  const hasNodes = selectedCount > 0;

  let emptyTitle = '本轮没有节点入选';
  let emptyDescription = '本轮检测未产生可发布的节点，原始节点已保留。';
  let showDevicesNote = stats.checkedCount > 0;
  if (snapshot.state === 'unpublished') {
    emptyTitle = '还没有可用的优选结果';
    emptyDescription = '添加订阅源并完成检测后，这里会按地区展示可用节点。';
    showDevicesNote = false;
  } else if (snapshot.state === 'published_empty') {
    emptyDescription = `本轮检测的 ${stats.checkedCount} 个节点均未通过 Gemini 访问检测或排名资格检查。`;
  } else if (snapshot.state === 'suspended' && snapshot.suspensionMessage) {
    emptyTitle = '分发已暂停';
    emptyDescription = snapshot.suspensionMessage;
    showDevicesNote = false;
  }

  const limitMenu = (
    <LimitMenu
      value={limit}
      onChange={(next) => void handleLimitChange(next)}
      buttonLabel={`每个地区最多 ${limit} 个`}
      className="home-limit"
      disabled={!hasNodes}
    />
  );

  return (
    <section className="home-region" aria-labelledby={headingId}>
      <div className="page-head">
        <div>
          <h1 id={headingId}>
            优选节点 <b aria-live="polite">{selectedCount}</b>
          </h1>
          <div className="summary">
            <button
              type="button"
              className="plain summary-button"
              onClick={() => setResultsOpen(true)}
              disabled={stats.checkedCount === 0}
              title="查看本轮检测结果"
            >
              <span>已检测 {stats.checkedCount} 个节点</span>
              <ChevronRightIcon />
            </button>
            <span className="sep" aria-hidden="true" />
            <span>{regions.length} 个国家和地区</span>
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

      {snapshot.carryOverNote ? (
        <p className="carry-note" role="status">
          {snapshot.carryOverNote}
        </p>
      ) : null}

      {hasNodes ? (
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
            </div>
          </section>

          <div className="groups">
            {selectedRegions.map(({ region, nodes }) => {
              const excess = region.nodes.length - nodes.length;
              const reasons: Array<[string, number]> = [
                ['Gemini 访问受限', region.rejected.restricted],
                ['暂时无法确认', region.rejected.unknown],
                ['出口 IP 发生变化', region.rejected.egressChanged],
                ['延迟检测失败', region.rejected.latencyFailed],
                ['出口重复', region.rejected.duplicate],
                ['超出地区上限', excess],
              ];
              const rejectedTotal = reasons.reduce((sum, [, count]) => sum + count, 0);
              const regionTitleId = `${baseId}-region-${region.regionCode}`;
              return (
                <article key={region.regionCode} className="region-card" aria-labelledby={regionTitleId}>
                  <div className="region">
                    <h2 id={regionTitleId}>
                      <FlagIcon code={region.regionCode} />
                      {region.regionName} <span className="count">{nodes.length} 个出口</span>
                    </h2>
                    <span className="ok">Gemini 可访问</span>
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
                        <tr key={node.id}>
                          <td className="node-name" title={node.name}>
                            {node.name}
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
                              title="用 Shadowrocket 导入此节点"
                              aria-label={`将${node.name}导入 Shadowrocket`}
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
                      {reasons
                        .filter(([, count]) => count > 0)
                        .map(([name, count]) => (
                          <span key={name}>
                            {name} {count} 个
                          </span>
                        ))}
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
              管理订阅源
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
    </section>
  );
}

function ResultsDialog({
  snapshot,
  limit,
  overLimit,
  selectedCount,
  onClose,
}: {
  snapshot: HomeSnapshot;
  limit: RegionLimit;
  overLimit: number;
  selectedCount: number;
  onClose: () => void;
}) {
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const { stats } = snapshot;
  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="dialog-results">
      <div className="dialog-head">
        <h2 id={titleId}>本轮检测结果</h2>
        <button type="button" className="plain close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="text">
        共检测 {stats.checkedCount} 个节点，{selectedCount} 个入选。
      </p>
      <div className="result-heading">
        <h3>Gemini 访问检测</h3>
        <span className={stats.webAccessibleCount > 0 ? 'ok' : 'tiny'}>
          {stats.webAccessibleCount} 个可访问
        </span>
      </div>
      <dl className="result-list">
        <div>
          <dt>Gemini 访问受限</dt>
          <dd>{stats.webRestrictedCount}</dd>
        </div>
        <div>
          <dt>暂时无法确认</dt>
          <dd>{stats.webUnknownCount}</dd>
        </div>
      </dl>
      <div className="result-heading">
        <h3>出口与延迟</h3>
        <span className="tiny">每个地区最多 {limit} 个</span>
      </div>
      <dl className="result-list">
        <div>
          <dt>出口地区未知</dt>
          <dd>{stats.unlocatedCount}</dd>
        </div>
        <div>
          <dt>出口 IP 发生变化</dt>
          <dd>{stats.egressChangedCount}</dd>
        </div>
        <div>
          <dt>延迟检测失败</dt>
          <dd>{stats.latencyFailedCount}</dd>
        </div>
        <div>
          <dt>出口重复</dt>
          <dd>{stats.duplicateEgressCount}</dd>
        </div>
        <div>
          <dt>超出地区上限</dt>
          <dd>{overLimit}</dd>
        </div>
      </dl>
      <p className="source-note">
        能正常打开 Gemini 提问界面即通过访问检测。出口 IP 变化或延迟检测失败的节点不参与本轮排名。
      </p>
    </Dialog>
  );
}

function ExportDialog({
  node,
  api,
  onClose,
}: {
  node: HomeNode;
  api: HomeApi;
  onClose: () => void;
}) {
  const baseId = useId();
  const titleId = `${baseId}-title`;
  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="dialog-export">
      <div className="dialog-head">
        <h2 id={titleId}>导出到 Shadowrocket</h2>
        <button type="button" className="plain close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="node-card">
        <strong>{node.name}</strong>
        <span>{node.egressIp}</span>
      </div>
      <div className="offer">
        <div>
          单节点订阅
          <span className="tiny">在手机上更新这条线路</span>
        </div>
        <CopyButton
          label="复制链接"
          ariaLabel={`复制「${node.name}」的单节点订阅链接`}
          getText={async () => (await api.getNodeExport(node.id)).url}
        />
      </div>
      <div className="offer">
        <div>
          扫码导入
          <span className="tiny">保存当前节点配置</span>
        </div>
        <button type="button" disabled>
          显示二维码
        </button>
      </div>
      <p className="note">模拟接口：仅演示导出流程，不生成真实二维码；复制失败可重试且不会更换地址。</p>
    </Dialog>
  );
}
