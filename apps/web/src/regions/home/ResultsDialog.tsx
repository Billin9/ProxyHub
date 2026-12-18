import { useId, useState } from 'react';
import type { ApiHomeSourceSummary } from '@proxyhub/contracts';
import { Dialog } from '../../components/Dialog.tsx';
import { ChevronDownIcon } from '../../components/Icons.tsx';
import type { HomeSnapshot } from './api.ts';

export interface ResultsDialogProps {
  snapshot: HomeSnapshot;
  onClose: () => void;
}

function SourceResult({
  source,
  latencyLabel,
}: {
  source: ApiHomeSourceSummary;
  latencyLabel: string;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const checked = source.checkedAt !== null;
  const summary = (
    <>
      <span className="source-result-name">
        <strong>{source.sourceName}</strong>
        {!source.enabled ? <span className="source-result-state">已停用</span> : null}
      </span>
      <span className="source-result-totals">
        <span>总 IP <b>{source.nodeCount}</b></span>
        <span>最终合格 <b>{checked ? source.qualifiedCount : '—'}</b></span>
        {!checked ? <span className="source-result-state">尚未检测</span> : null}
      </span>
    </>
  );

  return (
    <li className="source-result">
      {checked ? (
        <>
          <button
            type="button"
            className="source-result-summary"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            {summary}
            <ChevronDownIcon />
          </button>
          <dl id={id} hidden={!expanded} className="result-list source-result-details">
            <div><dt>延迟检测失败</dt><dd>{source.latencyFailedCount}</dd></div>
            <div><dt>{latencyLabel}</dt><dd>{source.latencyOverThresholdCount}</dd></div>
            <div><dt>没过 Gemini 检测</dt><dd>{source.geminiFailedCount}</dd></div>
            {source.otherUnqualifiedCount > 0 ? (
              <div><dt>其他未入选</dt><dd>{source.otherUnqualifiedCount}</dd></div>
            ) : null}
          </dl>
        </>
      ) : (
        <div className="source-result-summary">{summary}</div>
      )}
    </li>
  );
}

export function ResultsDialog({ snapshot, onClose }: ResultsDialogProps) {
  const titleId = useId();
  const { sourceSummaries, cacheRetest } = snapshot;
  const threshold = snapshot.prefilterMaxLatencyMs ?? 1000;
  const latencyLabel = threshold === 0 ? '延迟超过阈值' : `延迟超过 ${threshold} ms`;
  const suspended = snapshot.state === 'suspended';
  const cacheSources = (cacheRetest?.sourceNames ?? cacheRetest?.sourceIds)?.join('、');
  const status = suspended
    ? '分发已暂停'
    : cacheRetest && `缓存复测${cacheRetest.passed ? '通过' : '失败'}：${cacheSources}`;

  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="dialog-results">
      <div className="dialog-head">
        <h2 id={titleId}>订阅源检测概览</h2>
        <button type="button" className="plain close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="source-result-count">共 {sourceSummaries.length} 个订阅源</p>
      {status ? (
        <p className="source-result-notice" role="status">{status}</p>
      ) : null}
      <ul className="source-result-list" role="list">
        {sourceSummaries.map((source) => (
          <SourceResult key={source.sourceId} source={source} latencyLabel={latencyLabel} />
        ))}
      </ul>
    </Dialog>
  );
}
