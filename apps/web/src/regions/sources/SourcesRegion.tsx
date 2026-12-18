import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  MERGED_INTO_FULL_LABEL,
  TASK_STATUS_LABELS,
} from '@proxyhub/contracts';
import { errorMessage } from '../../api/errors.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useFeedback } from '../../components/Feedback.tsx';
import { PlusIcon } from '../../components/Icons.tsx';
import { formatLastSuccess } from '../../lib/time.ts';
import type {
  SourceImpactPreview,
  SourceInput,
  SourceItem,
  SourceUpdateTask,
  SourcesApi,
} from './api.ts';

export interface SourcesRegionProps {
  open: boolean;
  onClose: () => void;
  api: SourcesApi;
  onSourceCountChange?: (count: number) => void;
}

type View = 'list' | 'form' | 'impact';

type RowAction = 'edit' | 'remove' | 'toggle' | 'update';

type FocusTarget = { kind: 'add' } | { kind: 'row'; id: string; action: RowAction };

type ImpactKind = 'disable' | 'delete' | 'change_link';

interface PendingImpact {
  kind: ImpactKind;
  sourceId: string;
  preview: SourceImpactPreview;
  input?: SourceInput;
}

interface FormErrors {
  name?: string;
  url?: string;
  form?: string;
}

const IMPACT_HEADINGS: Record<ImpactKind, string> = {
  disable: '停用订阅源',
  delete: '删除订阅源',
  change_link: '切换订阅链接',
};

const IMPACT_CONFIRM_LABELS: Record<ImpactKind, string> = {
  disable: '确认停用',
  delete: '确认删除',
  change_link: '确认切换',
};

const IMPACT_PENDING_LABELS: Record<ImpactKind, string> = {
  disable: '正在停用…',
  delete: '正在删除…',
  change_link: '正在切换…',
};

function isTaskActive(task: SourceUpdateTask | null | undefined): boolean {
  return Boolean(task && task.status !== 'completed');
}

function fetchVisual(source: SourceItem): { state: string; label: string } {
  switch (source.syncState) {
    case 'ok':
      return { state: 'ready', label: source.syncMessage || '已同步' };
    case 'failed_using_cache':
      return { state: 'stale', label: source.syncMessage || '拉取失败 · 正在使用缓存' };
    case 'failed_no_cache':
      return { state: 'empty', label: source.syncMessage || '拉取失败 · 暂无可用缓存' };
    default:
      return { state: 'pending', label: source.syncMessage || '待同步' };
  }
}

function taskStatusLabel(task: SourceUpdateTask): string {
  if (task.status === 'queued' && task.mergedIntoFull) return MERGED_INTO_FULL_LABEL;
  return TASK_STATUS_LABELS[task.status];
}

function isTaskResultReflectedInSync(task: SourceUpdateTask, source: SourceItem): boolean {
  if (task.status !== 'completed' || task.mergedIntoFull === true) return false;
  return (
    (task.outcome === 'updated' && source.syncState === 'ok') ||
    (task.outcome === 'failed_using_cache' && source.syncState === 'failed_using_cache') ||
    (task.outcome === 'failed_no_cache' && source.syncState === 'failed_no_cache')
  );
}

/**
 * 订阅源业务区域（PH16）。以独立弹窗接入；打开时由 AppShell 渲染，
 * 内部只依赖 SourcesApi，不与其他业务区域共享状态。
 * 单源更新任务状态保存在 API 中：弹窗关闭后重新打开可恢复同一任务的进度。
 */
export function SourcesRegion({ open, onClose, api, onSourceCountChange }: SourcesRegionProps) {
  if (!open) return null;
  return <SourcesDialog onClose={onClose} api={api} onSourceCountChange={onSourceCountChange} />;
}

function SourcesDialog({
  onClose,
  api,
  onSourceCountChange,
}: {
  onClose: () => void;
  api: SourcesApi;
  onSourceCountChange?: (count: number) => void;
}) {
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [view, setView] = useState<View>('list');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [impact, setImpact] = useState<PendingImpact | null>(null);
  const [nameValue, setNameValue] = useState('');
  const [urlValue, setUrlValue] = useState('');
  const [formErrors, setFormErrors] = useState<FormErrors>({});
  const [impactError, setImpactError] = useState('');
  const [pending, setPending] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [submittingUpdateId, setSubmittingUpdateId] = useState<string | null>(null);
  const pendingFocusRef = useRef<FocusTarget | null>(null);
  const focusUrlRef = useRef(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const cancelImpactRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const onSourceCountChangeRef = useRef(onSourceCountChange);
  onSourceCountChangeRef.current = onSourceCountChange;
  const feedback = useFeedback();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const nameId = `${baseId}-name`;
  const urlId = `${baseId}-url`;
  const nameErrorId = `${baseId}-name-error`;
  const urlErrorId = `${baseId}-url-error`;
  const urlHintId = `${baseId}-url-hint`;
  const warningId = `${baseId}-warning`;

  const applySources = useCallback((list: SourceItem[]) => {
    setSources(list);
    onSourceCountChangeRef.current?.(list.length);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await api.list();
      applySources(list);
      setStatus('ready');
    } catch (caught) {
      setLoadError(errorMessage(caught, '无法加载订阅源'));
      setStatus('error');
    }
  }, [api, applySources]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!pending && focusUrlRef.current) {
      focusUrlRef.current = false;
      urlInputRef.current?.focus();
    }
  }, [pending]);

  useEffect(() => {
    if (status !== 'ready') return;
    if (view === 'form') {
      nameInputRef.current?.focus();
      return;
    }
    if (view === 'impact') {
      cancelImpactRef.current?.focus();
      return;
    }
    if (view === 'list' && pendingFocusRef.current) {
      const target = pendingFocusRef.current;
      pendingFocusRef.current = null;
      if (target.kind === 'add') {
        addButtonRef.current?.focus();
        return;
      }
      const rows = listRef.current?.querySelectorAll<HTMLElement>('[data-source-id]') ?? [];
      const row = Array.from(rows).find((element) => element.dataset.sourceId === target.id);
      const selectors: Record<RowAction, string> = {
        edit: 'button.edit',
        remove: 'button.remove',
        toggle: 'button.toggle',
        update: 'button.update',
      };
      const button = row?.querySelector<HTMLButtonElement>(selectors[target.action]);
      (button ?? addButtonRef.current)?.focus();
    }
  }, [view, sources, status]);

  const activeIdsKey = sources
    .filter((item) => isTaskActive(item.updateTask))
    .map((item) => item.id)
    .sort()
    .join(',');

  useEffect(() => {
    if (!activeIdsKey) return undefined;
    const activeIds = activeIdsKey.split(',');
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      const updates: SourceUpdateTask[] = [];
      let anyCompleted = false;
      for (const id of activeIds) {
        try {
          const task = await api.getUpdateTask(id);
          if (cancelled) return;
          if (!task) continue;
          updates.push(task);
          if (task.status === 'completed') anyCompleted = true;
        } catch {
          // 忽略单次轮询失败，保留当前进度，下一轮继续
        }
      }
      if (cancelled) return;
      if (anyCompleted) {
        try {
          const list = await api.list();
          if (!cancelled) applySources(list);
          return;
        } catch {
          // 列表暂不可用时仍先显示任务完成状态
        }
      }
      if (updates.length > 0) {
        setSources((current) =>
          current.map((item) => {
            const task = updates.find((candidate) => candidate.sourceId === item.id);
            return task ? { ...item, updateTask: task } : item;
          }),
        );
      }
    };

    const schedule = () => {
      timer = setTimeout(() => {
        void poll().finally(() => {
          if (!cancelled) schedule();
        });
      }, 80);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [activeIdsKey, api, applySources]);

  const openForm = (source: SourceItem | null) => {
    setEditingId(source?.id ?? null);
    setNameValue(source?.name ?? '');
    setUrlValue(source?.url ?? '');
    setFormErrors({});
    setImpact(null);
    setImpactError('');
    setView('form');
  };

  const cancelForm = () => {
    setFormErrors({});
    pendingFocusRef.current = editingId ? { kind: 'row', id: editingId, action: 'edit' } : { kind: 'add' };
    setEditingId(null);
    setView('list');
  };

  const cancelImpact = () => {
    if (!impact) {
      setView('list');
      return;
    }
    setImpactError('');
    if (impact.kind === 'change_link') {
      setImpact(null);
      setView('form');
      return;
    }
    pendingFocusRef.current = {
      kind: 'row',
      id: impact.sourceId,
      action: impact.kind === 'disable' ? 'toggle' : 'remove',
    };
    setImpact(null);
    setView('list');
  };

  const handleDialogClose = () => {
    if (pending) return;
    if (view === 'form') {
      cancelForm();
      return;
    }
    if (view === 'impact') {
      cancelImpact();
      return;
    }
    onClose();
  };

  const handleFormSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const name = nameValue.trim();
    const url = urlValue.trim();
    const nextErrors: FormErrors = {};
    if (!name) nextErrors.name = '请填写订阅名称';
    else if (name.length > 60) nextErrors.name = '订阅名称不能超过 60 个字符';
    if (!url) {
      nextErrors.url = '请填写订阅链接';
    } else {
      let parsed: URL | null = null;
      try {
        parsed = new URL(url);
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.protocol !== 'https:') {
        nextErrors.url = '请填写有效的 HTTPS 订阅链接';
      }
    }
    if (Object.keys(nextErrors).length > 0) {
      setFormErrors(nextErrors);
      if (nextErrors.name) nameInputRef.current?.focus();
      else urlInputRef.current?.focus();
      return;
    }

    const editingSource =
      editingId === null ? null : sources.find((item) => item.id === editingId) ?? null;
    if (editingId !== null && !editingSource) {
      setFormErrors({ form: '订阅源不存在，请关闭弹窗后重试' });
      return;
    }

    setPending(true);
    setFormErrors({});
    try {
      if (editingSource) {
        if (url === editingSource.url) {
          const result = await api.update(editingSource.id, { name, url });
          if (!result.ok) {
            setFormErrors({ form: result.message });
            return;
          }
          const list = await api.list();
          applySources(list);
          feedback.notify('success', result.message);
          pendingFocusRef.current = { kind: 'row', id: editingSource.id, action: 'edit' };
          setEditingId(null);
          setView('list');
          return;
        }
        const preview = await api.previewChangeLink(editingSource.id, url);
        if (!preview.ok || !preview.preview) {
          setFormErrors({ form: preview.message || '换链失败，未切换，已保留原链接和缓存' });
          focusUrlRef.current = true;
          return;
        }
        setImpact({
          kind: 'change_link',
          sourceId: editingSource.id,
          preview: preview.preview,
          input: { name, url },
        });
        setImpactError('');
        setView('impact');
        return;
      }

      const result = await api.create({ name, url });
      const list = await api.list();
      applySources(list);
      if (result.source?.syncState === 'failed_no_cache') {
        feedback.notify('warning', result.message);
      } else {
        feedback.notify('success', result.message);
      }
      pendingFocusRef.current = { kind: 'add' };
      setEditingId(null);
      setView('list');
    } catch (caught) {
      setFormErrors({
        form: errorMessage(
          caught,
          editingId !== null
            ? '保存订阅源失败，已保留原值，请检查网络后重试'
            : '添加订阅源失败，请检查网络后重试',
        ),
      });
    } finally {
      setPending(false);
    }
  };

  const startImpactPreview = async (source: SourceItem, kind: 'disable' | 'delete') => {
    if (rowBusyId !== null || pending) return;
    setRowBusyId(source.id);
    try {
      const preview = await api.previewImpact(source.id, kind);
      setImpact({ kind, sourceId: source.id, preview });
      setImpactError('');
      setView('impact');
    } catch (caught) {
      feedback.notify('error', errorMessage(caught, '无法获取影响范围，请稍后重试'));
    } finally {
      setRowBusyId(null);
    }
  };

  const handleToggle = async (source: SourceItem) => {
    if (rowBusyId !== null || pending) return;
    if (source.enabled) {
      await startImpactPreview(source, 'disable');
      return;
    }
    setRowBusyId(source.id);
    try {
      const result = await api.setEnabled(source.id, true);
      const list = await api.list();
      applySources(list);
      if (result.ok) feedback.notify('success', result.message);
      else feedback.notify('warning', result.message);
    } catch (caught) {
      feedback.notify('error', errorMessage(caught, `启用订阅源「${source.name}」失败，请稍后重试`));
    } finally {
      setRowBusyId(null);
    }
  };

  const confirmImpact = async () => {
    if (!impact || pending) return;
    setPending(true);
    setImpactError('');
    try {
      if (impact.kind === 'change_link' && impact.input) {
        const result = await api.update(impact.sourceId, impact.input);
        if (!result.ok) {
          setImpactError(result.message);
          return;
        }
        const list = await api.list();
        applySources(list);
        feedback.notify('success', result.message);
        pendingFocusRef.current = { kind: 'row', id: impact.sourceId, action: 'edit' };
        setEditingId(null);
        setImpact(null);
        setView('list');
        return;
      }
      if (impact.kind === 'disable') {
        const result = await api.setEnabled(impact.sourceId, false);
        if (!result.ok) {
          setImpactError(result.message);
          return;
        }
        const list = await api.list();
        applySources(list);
        feedback.notify('success', result.message);
        pendingFocusRef.current = { kind: 'row', id: impact.sourceId, action: 'toggle' };
        setImpact(null);
        setView('list');
        return;
      }
      const result = await api.remove(impact.sourceId);
      if (!result.ok) {
        setImpactError(result.message);
        return;
      }
      const list = await api.list();
      applySources(list);
      feedback.notify('success', result.message);
      pendingFocusRef.current = { kind: 'add' };
      setImpact(null);
      setView('list');
    } catch (caught) {
      setImpactError(errorMessage(caught, '操作失败，数据未改变，请检查网络后重试'));
    } finally {
      setPending(false);
    }
  };

  const handleUpdate = async (source: SourceItem) => {
    if (submittingUpdateId !== null || isTaskActive(source.updateTask) || !source.enabled) return;
    setSubmittingUpdateId(source.id);
    try {
      const task = await api.requestUpdate(source.id);
      setSources((current) =>
        current.map((item) => (item.id === source.id ? { ...item, updateTask: task } : item)),
      );
    } catch (caught) {
      feedback.notify('error', errorMessage(caught, `提交更新「${source.name}」失败，请稍后重试`));
    } finally {
      setSubmittingUpdateId(null);
    }
  };

  let heading = '订阅源';
  if (view === 'form') heading = editingId ? '编辑订阅' : '添加订阅';
  else if (view === 'impact' && impact) heading = IMPACT_HEADINGS[impact.kind];

  const urlChanging =
    editingId !== null &&
    urlValue.trim() !== (sources.find((item) => item.id === editingId)?.url ?? '');

  return (
    <Dialog labelledBy={titleId} onClose={handleDialogClose} className="dialog-sources">
      <div className="dialog-head">
        <div className="source-caption">
          <h2 id={titleId}>{heading}</h2>
          {view === 'list' ? <span className="tiny source-schedule">每天 03:00 自动更新</span> : null}
        </div>
        {view === 'list' ? (
          <button
            ref={addButtonRef}
            type="button"
            className="strong"
            onClick={() => openForm(null)}
            data-autofocus
          >
            <PlusIcon />
            添加订阅
          </button>
        ) : null}
        <button type="button" className="plain close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>

      {view === 'list' ? (
        status === 'loading' ? (
          <p className="list-status" role="status">
            正在加载订阅源…
          </p>
        ) : status === 'error' ? (
          <div className="state-inline" role="alert">
            <p>无法加载订阅源：{loadError}</p>
            <button type="button" className="strong" onClick={() => void refresh()}>
              重试
            </button>
          </div>
        ) : (
          <>
            {sources.length > 0 ? (
              <div id="source-columns" className="source-columns" aria-hidden="true">
                <span>订阅信息</span>
                <span>同步状态</span>
                <span>操作</span>
              </div>
            ) : null}
            <div className="source-list" ref={listRef}>
              {sources.length === 0 ? (
                <p className="source-empty">还没有订阅源，点击右上角添加订阅。</p>
              ) : (
                sources.map((source) => {
                  const task = source.updateTask;
                  const taskActive = isTaskActive(task);
                  const updating = submittingUpdateId === source.id || taskActive;
                  const visual = fetchVisual(source);
                  const rowBusy = rowBusyId === source.id;
                  const toggleLabel = source.enabled ? '停用' : '启用';
                  return (
                    <div
                      key={source.id}
                      className={source.enabled ? 'offer' : 'offer is-disabled'}
                      data-source-id={source.id}
                    >
                      <div className="source-info">
                        <div className="source-heading">
                          <strong title={source.name}>{source.name}</strong>
                          <small>
                            {source.nodeCount !== null ? `${source.nodeCount} 个节点` : '暂无缓存'}
                          </small>
                          {!source.enabled ? (
                            <span className="source-status-tag">已停用</span>
                          ) : null}
                        </div>
                        <span className="source-domain" title={source.domain}>
                          {source.domain}
                        </span>
                      </div>
                      <div
                        className="sync"
                        data-state={visual.state}
                        role="status"
                        aria-atomic="true"
                        aria-label={`${source.name}同步状态`}
                      >
                        <span className="sync-label">{visual.label}</span>
                        <small>{formatLastSuccess(source.lastSuccessAt)}</small>
                      </div>
                      <div className="source-actions">
                        <button
                          type="button"
                          className="update"
                          onClick={() => void handleUpdate(source)}
                          disabled={updating || !source.enabled}
                          aria-label={updating ? `正在更新 ${source.name}` : `立即更新 ${source.name}`}
                          title={!source.enabled ? '订阅源已停用，启用后可更新' : undefined}
                        >
                          {updating ? '更新中…' : '立即更新'}
                        </button>
                        <button
                          type="button"
                          className="plain edit"
                          aria-label={`编辑 ${source.name}`}
                          onClick={() => openForm(source)}
                          disabled={rowBusy || pending}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className={`plain toggle${source.enabled ? '' : ' enable'}`}
                          aria-label={`${toggleLabel} ${source.name}`}
                          onClick={() => void handleToggle(source)}
                          disabled={rowBusy || pending}
                        >
                          {toggleLabel}
                        </button>
                        <button
                          type="button"
                          className="plain remove"
                          aria-label={`删除 ${source.name}`}
                          onClick={() => void startImpactPreview(source, 'delete')}
                          disabled={rowBusy || pending}
                        >
                          删除
                        </button>
                      </div>
                      {task && !isTaskResultReflectedInSync(task, source) ? (
                        <div
                          className="source-task"
                          role="status"
                          aria-atomic="true"
                          aria-label={`${source.name}更新进度`}
                          data-status={task.status}
                          data-merged={task.mergedIntoFull ? 'true' : undefined}
                          data-outcome={task.outcome ?? undefined}
                        >
                          <span className="task-status">{taskStatusLabel(task)}</span>
                          {task.mergedIntoFull ? (
                            <span className="task-scope">按全量检测范围执行</span>
                          ) : null}
                          <span className="task-message">{task.message}</span>
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
            <p className="source-note">
              订阅源缓存与单源任务状态保存在服务端，关闭弹窗后重新打开仍可继续查看进度。
            </p>
          </>
        )
      ) : null}

      {view === 'form' ? (
        <form className="source-form" noValidate autoComplete="off" onSubmit={(event) => void handleFormSubmit(event)}>
          <div className="field-block">
            <label htmlFor={nameId}>订阅名称</label>
            <input
              ref={nameInputRef}
              id={nameId}
              type="text"
              value={nameValue}
              onChange={(event) => {
                setNameValue(event.target.value);
                if (formErrors.name) setFormErrors((previous) => ({ ...previous, name: undefined }));
              }}
              placeholder="例如 日常使用"
              maxLength={60}
              disabled={pending}
              aria-invalid={formErrors.name ? true : undefined}
              aria-describedby={formErrors.name ? nameErrorId : undefined}
            />
            {formErrors.name ? (
              <p id={nameErrorId} className="field-error" role="alert">
                {formErrors.name}
              </p>
            ) : null}
          </div>
          <div className="field-block">
            <label htmlFor={urlId}>订阅链接</label>
            <input
              ref={urlInputRef}
              id={urlId}
              type="url"
              value={urlValue}
              onChange={(event) => {
                setUrlValue(event.target.value);
                if (formErrors.url || formErrors.form) {
                  setFormErrors((previous) => ({ ...previous, url: undefined, form: undefined }));
                }
              }}
              placeholder="https://example.com/sub"
              spellCheck={false}
              autoCapitalize="off"
              disabled={pending}
              aria-invalid={formErrors.url ? true : undefined}
              aria-describedby={
                formErrors.url ? urlErrorId : editingId !== null ? urlHintId : undefined
              }
            />
            {formErrors.url ? (
              <p id={urlErrorId} className="field-error" role="alert">
                {formErrors.url}
              </p>
            ) : null}
            {editingId !== null ? (
              <p id={urlHintId} className="source-hint">
                仅修改名称会保留原缓存与来源身份；更换链接会先验证新清单，失败时保留原链接和缓存。
              </p>
            ) : null}
          </div>
          {formErrors.form ? (
            <p className="form-error" role="alert">
              {formErrors.form}
            </p>
          ) : null}
          <div className="source-footer">
            <button type="button" className="plain" onClick={cancelForm} disabled={pending}>
              取消
            </button>
            <button type="submit" className="strong" disabled={pending}>
              {pending ? (urlChanging ? '正在验证新链接…' : '正在保存…') : '保存'}
            </button>
          </div>
        </form>
      ) : null}

      {view === 'impact' && impact ? (
        <div id={warningId} className="source-impact">
          <p className="source-warning">{impact.preview.message}</p>
          <dl className="impact-list">
            <div>
              <dt>影响范围</dt>
              <dd>{impact.preview.scopeText}</dd>
            </div>
            <div>
              <dt>失效数量</dt>
              <dd>
                {impact.preview.invalidatedLinkCount} 个已发单节点链接（受影响已发布节点{' '}
                {impact.preview.affectedPublishedNodeCount} 个）
              </dd>
            </div>
            <div>
              <dt>重新生成</dt>
              <dd>{impact.preview.regenerationText}</dd>
            </div>
          </dl>
          {impactError ? (
            <p className="form-error" role="alert">
              {impactError}
            </p>
          ) : null}
          <div className="source-footer">
            <button
              ref={cancelImpactRef}
              type="button"
              className="plain"
              onClick={cancelImpact}
              disabled={pending}
            >
              取消
            </button>
            <button
              type="button"
              className="danger"
              aria-describedby={warningId}
              onClick={() => void confirmImpact()}
              disabled={pending}
            >
              {pending ? IMPACT_PENDING_LABELS[impact.kind] : IMPACT_CONFIRM_LABELS[impact.kind]}
            </button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
