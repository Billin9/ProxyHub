import { useId } from 'react';
import type { CarryOverReason, RegionLimit } from '@proxyhub/contracts';
import { Dialog } from '../../components/Dialog.tsx';
import { formatUtc8Time } from '../../lib/time.ts';
import type { HomeSnapshot } from './api.ts';

export interface ResultsDialogProps {
  snapshot: HomeSnapshot;
  limit: RegionLimit;
  overLimit: number;
  selectedCount: number;
  onClose: () => void;
}

const CARRY_OVER_REASON_LABELS: Record<CarryOverReason, string> = {
  all_unknown: '本次范围内全部无法确认',
  interrupted: '整轮检测中断',
  pruned_mixed: '剔除明确落选项后沿用',
  out_of_scope: '未纳入本轮检测范围',
};

function sourceNames(ids: readonly string[], names?: readonly string[]): string {
  if (names && names.length === ids.length) return names.join('、');
  return ids.length > 0 ? ids.join('、') : '未知来源';
}

function sourceLabel(snapshot: HomeSnapshot): string {
  if (snapshot.scope.kind !== 'sources') return '';
  return sourceNames(snapshot.scope.sourceIds, snapshot.scope.sourceNames);
}

/** 本轮检测结果弹窗：先展示网页访问判定，再展示排名资格、去重与地区上限，并单列沿用旧结果。 */
export function ResultsDialog({
  snapshot,
  limit,
  overLimit,
  selectedCount,
  onClose,
}: ResultsDialogProps) {
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const { stats } = snapshot;
  const scopeSources = sourceLabel(snapshot);
  const isSingleSource = snapshot.scope.kind === 'sources';
  const suspended = snapshot.state === 'suspended';

  const carriedNodes = snapshot.regions.flatMap((region) =>
    region.nodes.filter((node) => node.origin === 'carried_over'),
  );
  const carriedCount = carriedNodes.length;
  const earliestCarried =
    snapshot.carryOver?.earliestConfirmedAt ??
    carriedNodes.reduce<string | null>((earliest, node) => {
      if (!earliest) return node.confirmedAt;
      return Date.parse(node.confirmedAt) < Date.parse(earliest) ? node.confirmedAt : earliest;
    }, null);

  const carrySources = snapshot.carryOver
    ? sourceNames(snapshot.carryOver.sourceIds, snapshot.carryOver.sourceNames)
    : '';
  const carryReasons = snapshot.carryOver
    ? snapshot.carryOver.reasons.map((reason) => CARRY_OVER_REASON_LABELS[reason]).join('、')
    : '';

  const cacheRetest = snapshot.cacheRetest;
  const cacheRetestSources = cacheRetest
    ? sourceNames(cacheRetest.sourceIds, cacheRetest.sourceNames)
    : '';

  let summaryText: string;
  if (suspended) {
    summaryText = `本轮检测 ${stats.checkedCount} 个节点；分发已暂停，当前 0 个可分发节点。`;
  } else if (isSingleSource) {
    summaryText = `本轮检测 ${stats.checkedCount} 个节点；当前分发 ${selectedCount} 个节点。`;
  } else {
    summaryText = `共检测 ${stats.checkedCount} 个节点，${selectedCount} 个入选。`;
  }

  const egressUnverifiable = stats.egressUnverifiableCount ?? 0;
  const conversionError = stats.conversionErrorCount ?? 0;
  const protocolIncompatible = stats.protocolIncompatibleCount ?? 0;

  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="dialog-results">
      <div className="dialog-head">
        <h2 id={titleId}>本轮检测结果</h2>
        <button type="button" className="plain close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="text">{summaryText}</p>
      {isSingleSource && !suspended ? (
        <p className="tiny result-scope-note">
          本轮仅更新来源：{scopeSources}；检测数与当前分发数分别统计，不跨范围相除。
        </p>
      ) : null}
      {cacheRetest?.passed ? (
        <p className="result-cache-note" role="status">
          缓存复测通过：来源「{cacheRetestSources}」拉取失败
          {cacheRetest.failedReason ? `（${cacheRetest.failedReason}）` : ''}
          ，本次使用缓存清单重新检测，节点为本轮新通过。
        </p>
      ) : null}
      {suspended && snapshot.suspension ? (
        <p className="result-scope-note" role="status">
          分发已暂停：{snapshot.suspension.message}
        </p>
      ) : null}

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

      {stats.webAccessibleCount > 0 ? (
        <>
          <div className="result-heading">
            <h3>出口与延迟</h3>
            <span className="tiny">
              {isSingleSource
                ? `当前排名 ${stats.rankedNodeCount} 个出口`
                : `去重后 ${stats.rankedNodeCount} 个可排名出口`}{' '}
              · 每个地区最多 {limit} 个
            </span>
          </div>
          <dl className="result-list">
            {egressUnverifiable > 0 ? (
              <div>
                <dt>出口 IP 无法确认</dt>
                <dd>{egressUnverifiable}</dd>
              </div>
            ) : null}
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
            {conversionError > 0 ? (
              <div>
                <dt>转换异常</dt>
                <dd>{conversionError}</dd>
              </div>
            ) : null}
            {protocolIncompatible > 0 ? (
              <div>
                <dt>格式不兼容</dt>
                <dd>{protocolIncompatible}</dd>
              </div>
            ) : null}
            <div>
              <dt>出口重复</dt>
              <dd>{stats.duplicateEgressCount}</dd>
            </div>
            <div>
              <dt>超出地区上限</dt>
              <dd>{overLimit}</dd>
            </div>
          </dl>
        </>
      ) : null}

      {carriedCount > 0 || snapshot.carryOver ? (
        <>
          <div className="result-heading">
            <h3>沿用旧结果</h3>
            {earliestCarried ? (
              <span className="tiny">最早确认 {formatUtc8Time(earliestCarried)}</span>
            ) : null}
          </div>
          <dl className="result-list">
            <div>
              <dt>上次通过（沿用旧结果）</dt>
              <dd>{snapshot.carryOver?.count ?? carriedCount}</dd>
            </div>
            {carrySources ? (
              <div>
                <dt>沿用来源</dt>
                <dd>{carrySources}</dd>
              </div>
            ) : null}
            {carryReasons ? (
              <div>
                <dt>沿用原因</dt>
                <dd>{carryReasons}</dd>
              </div>
            ) : null}
          </dl>
        </>
      ) : null}

      <p className="source-note">
        能正常打开 Gemini 提问界面即通过访问检测。出口 IP 变化、延迟检测失败或出口地区未知的节点不参与本轮排名。
      </p>
    </Dialog>
  );
}
