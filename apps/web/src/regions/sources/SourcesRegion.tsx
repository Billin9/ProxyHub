import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { errorMessage } from '../../api/errors.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useFeedback } from '../../components/Feedback.tsx';
import { PlusIcon } from '../../components/Icons.tsx';
import { formatLastSuccess } from '../../lib/time.ts';
import type { SourceItem, SourcesApi } from './api.ts';

export interface SourcesRegionProps {
  open: boolean;
  onClose: () => void;
  api: SourcesApi;
  onSourceCountChange?: (count: number) => void;
}

type View = 'list' | 'form' | 'delete';

type FocusTarget = { kind: 'add' } | { kind: 'row'; id: string; action: 'edit' | 'remove' };

interface FormErrors {
  name?: string;
  url?: string;
  form?: string;
}

/**
 * 订阅源业务区域（PH16 接续）。以独立弹窗接入；打开时由 AppShell 渲染，
 * 内部只依赖 SourcesApi，不与其他业务区域共享状态。
 */
export function SourcesRegion({ open, onClose, api, onSourceCountChange }: SourcesRegionProps) {
  if (!open) return null;
  return <SourcesDialog onClose={onClose} api={api} onSourceCountChange={onSourceCountChange} />;
}

function syncVisualState(source: SourceItem, updating: boolean): { state: string; label: string } {
  if (updating) return { state: 'running', label: '同步中…' };
  switch (source.syncState) {
    case 'ok':
      return { state: 'ready', label: source.syncMessage || '已同步' };
    case 'failed_using_cache':
      return { state: 'stale', label: source.syncMessage || '拉取超时 · 正在使用缓存' };
    case 'failed_no_cache':
      return { state: 'stale', label: source.syncMessage || '拉取失败 · 暂无可用缓存' };
    default:
      return { state: 'pending', label: source.syncMessage || '待同步' };
  }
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
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [nameValue, setNameValue] = useState('');
  const [urlValue, setUrlValue] = useState('');
  const [formErrors, setFormErrors] = useState<FormErrors>({});
  const [deleteError, setDeleteError] = useState('');
  const [pending, setPending] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const pendingFocusRef = useRef<FocusTarget | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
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
  const warningId = `${baseId}-warning`;

  const refresh = useCallback(async () => {
    try {
      const list = await api.list();
      setSources(list);
      onSourceCountChangeRef.current?.(list.length);
      setStatus('ready');
    } catch (caught) {
      setLoadError(errorMessage(caught, '无法加载订阅源'));
      setStatus('error');
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (view === 'form') {
      nameInputRef.current?.focus();
      return;
    }
    if (view === 'delete') {
      cancelDeleteRef.current?.focus();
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
      const selector = target.action === 'edit' ? 'button.edit' : 'button.remove';
      const button = row?.querySelector<HTMLButtonElement>(selector);
      (button ?? addButtonRef.current)?.focus();
    }
  }, [view, sources]);

  const deleteTarget = deletingId === null ? null : sources.find((item) => item.id === deletingId) ?? null;

  const openForm = (source: SourceItem | null) => {
    setEditingId(source?.id ?? null);
    setNameValue(source?.name ?? '');
    setUrlValue(source?.url ?? '');
    setFormErrors({});
    setView('form');
  };

  const cancelForm = () => {
    pendingFocusRef.current = editingId ? { kind: 'row', id: editingId, action: 'edit' } : { kind: 'add' };
    setFormErrors({});
    setView('list');
  };

  const startDelete = (source: SourceItem) => {
    setDeletingId(source.id);
    setDeleteError('');
    setView('delete');
  };

  const cancelDelete = () => {
    pendingFocusRef.current = deletingId ? { kind: 'row', id: deletingId, action: 'remove' } : { kind: 'add' };
    setDeleteError('');
    setView('list');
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

    setPending(true);
    setFormErrors({});
    const wasEditing = editingId;
    try {
      if (wasEditing) await api.update(wasEditing, { name, url });
      else await api.create({ name, url });
      const list = await api.list();
      setSources(list);
      onSourceCountChangeRef.current?.(list.length);
      feedback.notify(
        'success',
        wasEditing ? `已保存订阅源「${name}」` : `已添加订阅源「${name}」`,
      );
      pendingFocusRef.current = wasEditing
        ? { kind: 'row', id: wasEditing, action: 'edit' }
        : { kind: 'add' };
      setEditingId(null);
      setView('list');
    } catch (caught) {
      setFormErrors({ form: errorMessage(caught, '保存订阅源失败，请检查网络后重试') });
    } finally {
      setPending(false);
    }
  };

  const confirmDelete = async () => {
    if (pending || !deleteTarget) return;
    setPending(true);
    setDeleteError('');
    try {
      await api.remove(deleteTarget.id);
      const list = await api.list();
      setSources(list);
      onSourceCountChangeRef.current?.(list.length);
      feedback.notify('success', `已删除订阅源「${deleteTarget.name}」`);
      setDeletingId(null);
      pendingFocusRef.current = { kind: 'add' };
      setView('list');
    } catch (caught) {
      setDeleteError(errorMessage(caught, '删除订阅源失败，请检查网络后重试'));
    } finally {
      setPending(false);
    }
  };

  const handleUpdate = async (source: SourceItem) => {
    if (updatingId !== null) return;
    setUpdatingId(source.id);
    try {
      const updated = await api.requestUpdate(source.id);
      setSources((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      feedback.notify('success', `已更新订阅源「${source.name}」（模拟）`);
    } catch (caught) {
      feedback.notify('error', errorMessage(caught, `更新订阅源「${source.name}」失败`));
    } finally {
      setUpdatingId(null);
    }
  };

  let heading = '订阅源';
  if (view === 'form') heading = editingId ? '编辑订阅' : '添加订阅';
  else if (view === 'delete') heading = '删除订阅源';

  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="dialog-sources">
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
                  const updating = updatingId === source.id;
                  const visual = syncVisualState(source, updating);
                  return (
                    <div key={source.id} className="offer" data-source-id={source.id}>
                      <div className="source-info">
                        <div className="source-heading">
                          <strong title={source.name}>{source.name}</strong>
                          <small>
                            {source.nodeCount !== null ? `${source.nodeCount} 个节点` : '待检测'}
                          </small>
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
                          disabled={updating}
                          aria-label={updating ? `正在更新 ${source.name}` : `立即更新 ${source.name}`}
                        >
                          {updating ? '更新中…' : '立即更新'}
                        </button>
                        <button
                          type="button"
                          className="plain edit"
                          aria-label={`编辑 ${source.name}`}
                          onClick={() => openForm(source)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="plain remove"
                          aria-label={`删除 ${source.name}`}
                          onClick={() => startDelete(source)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <p className="source-note">
              模拟接口：订阅源操作仅在当前页面有效；真实拉取、缓存与任务由 PH16 接入。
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
                if (formErrors.url) setFormErrors((previous) => ({ ...previous, url: undefined }));
              }}
              placeholder="https://example.com/sub"
              spellCheck={false}
              autoCapitalize="off"
              disabled={pending}
              aria-invalid={formErrors.url ? true : undefined}
              aria-describedby={formErrors.url ? urlErrorId : undefined}
            />
            {formErrors.url ? (
              <p id={urlErrorId} className="field-error" role="alert">
                {formErrors.url}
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
              {pending ? '正在保存…' : '保存'}
            </button>
          </div>
        </form>
      ) : null}

      {view === 'delete' && deleteTarget ? (
        <div className="source-delete">
          <p id={warningId} className="source-warning">
            确定删除「{deleteTarget.name}」吗？会清除该源的本地节点缓存，并从优选订阅中撤下该源的节点。设备上可能仍会显示之前导入的节点。
          </p>
          {deleteError ? (
            <p className="form-error" role="alert">
              {deleteError}
            </p>
          ) : null}
          <div className="source-footer">
            <button
              ref={cancelDeleteRef}
              type="button"
              className="plain"
              onClick={cancelDelete}
              disabled={pending}
            >
              取消
            </button>
            <button
              type="button"
              className="danger"
              aria-describedby={warningId}
              onClick={() => void confirmDelete()}
              disabled={pending}
            >
              {pending ? '正在删除…' : '确认删除'}
            </button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
