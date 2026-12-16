import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { isValidRegionLimit, type RegionLimit } from '@proxyhub/contracts';
import { errorMessage } from '../../api/errors.ts';
import { CopyButton } from '../../components/CopyButton.tsx';
import { Dialog } from '../../components/Dialog.tsx';
import { useFeedback } from '../../components/Feedback.tsx';
import {
  ChevronLeftIcon,
  MoreIcon,
  PlusIcon,
} from '../../components/Icons.tsx';
import { LimitMenu } from '../../components/LimitMenu.tsx';
import { Menu } from '../../components/Menu.tsx';
import { createRequestId } from '../../lib/id.ts';
import type {
  ConfigSubscription,
  ConfigSubscriptionInput,
  SubscriptionClient,
  SubscriptionsApi,
  TemplateCatalog,
} from './api.ts';

export interface SubscriptionsRegionProps {
  open: boolean;
  onClose: () => void;
  api: SubscriptionsApi;
  /** 新建表单默认带入的首页当前上限；表单内修改不回写首页。 */
  defaultLimit: RegionLimit;
}

type View = 'list' | 'form' | 'rename' | 'delete';
type PendingAction = 'save' | 'rename' | 'delete' | null;
type ClientDraft = { file: string; target: string };
type FocusTarget = { kind: 'add' } | { kind: 'row'; id: string };

function clientLabel(client: SubscriptionClient): string {
  return client === 'clash' ? 'Clash' : 'QX';
}

function buildDrafts(
  catalog: TemplateCatalog,
  items: readonly ConfigSubscription[],
): Record<SubscriptionClient, ClientDraft> {
  const build = (client: SubscriptionClient): ClientDraft => {
    const entry = catalog[client];
    const last = items.find((item) => item.client === client);
    const file =
      last && entry.files.includes(last.file) ? last.file : entry.files[0] ?? '';
    const targets = entry.targets[file] ?? [];
    const target =
      last && targets.includes(last.target) ? last.target : targets[0] ?? '';
    return { file, target };
  };
  return { clash: build('clash'), qx: build('qx') };
}

/**
 * 配置订阅业务区域（PH18 接续）。以独立弹窗接入，只依赖 SubscriptionsApi；
 * 表单内的上限与模板选择只属于本次草稿，不回写首页或已有订阅。
 */
export function SubscriptionsRegion({
  open,
  onClose,
  api,
  defaultLimit,
}: SubscriptionsRegionProps) {
  if (!open) return null;
  return <SubscriptionsDialog onClose={onClose} api={api} defaultLimit={defaultLimit} />;
}

function SubscriptionsDialog({
  onClose,
  api,
  defaultLimit,
}: {
  onClose: () => void;
  api: SubscriptionsApi;
  defaultLimit: RegionLimit;
}) {
  const [catalog, setCatalog] = useState<TemplateCatalog | null>(null);
  const [items, setItems] = useState<ConfigSubscription[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [view, setView] = useState<View>('list');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [nameValue, setNameValue] = useState('');
  const [formErrors, setFormErrors] = useState<{ name?: string; form?: string }>({});
  const [client, setClient] = useState<SubscriptionClient>('clash');
  const [limitValue, setLimitValue] = useState<RegionLimit>(defaultLimit);
  const [drafts, setDrafts] = useState<Record<SubscriptionClient, ClientDraft>>({
    clash: { file: '', target: '' },
    qx: { file: '', target: '' },
  });
  const [renameValue, setRenameValue] = useState('');
  const [renameErrors, setRenameErrors] = useState<{ name?: string; form?: string }>({});
  const [deleteError, setDeleteError] = useState('');
  const [moreMenu, setMoreMenu] = useState<{ itemId: string; anchor: HTMLElement } | null>(null);
  const [autoCopyId, setAutoCopyId] = useState<string | null>(null);
  const pendingFocusRef = useRef<FocusTarget | null>(null);
  const requestRef = useRef<{ signature: string; id: string } | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const feedback = useFeedback();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const moreMenuId = `${baseId}-more`;
  const nameId = `${baseId}-name`;
  const renameId = `${baseId}-rename`;
  const warningId = `${baseId}-warning`;
  const nameErrorId = `${baseId}-name-error`;
  const renameErrorId = `${baseId}-rename-error`;

  const resetNewForm = useCallback(
    (catalogData: TemplateCatalog, listData: readonly ConfigSubscription[]) => {
      requestRef.current = null;
      setClient('clash');
      setDrafts(buildDrafts(catalogData, listData));
      setNameValue('');
      setLimitValue(defaultLimit);
      setFormErrors({});
    },
    [defaultLimit],
  );

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      const [catalogData, listData] = await Promise.all([
        api.getTemplateCatalog(),
        api.list(),
      ]);
      setCatalog(catalogData);
      setItems(listData);
      setActiveId(null);
      if (listData.length === 0) {
        resetNewForm(catalogData, []);
        setView('form');
      } else {
        pendingFocusRef.current = { kind: 'add' };
        setView('list');
      }
      setStatus('ready');
    } catch (caught) {
      setLoadError(errorMessage(caught, '无法加载配置订阅'));
      setStatus('error');
    }
  }, [api, resetNewForm]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (status !== 'ready') return;
    if (view === 'form') {
      nameInputRef.current?.focus();
      return;
    }
    if (view === 'rename') {
      const input = renameInputRef.current;
      if (input) {
        input.focus({ preventScroll: true });
        input.select();
      }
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
      const rows = listRef.current?.querySelectorAll<HTMLElement>('[data-config-id]') ?? [];
      const row = Array.from(rows).find((element) => element.dataset.configId === target.id);
      const button = row?.querySelector<HTMLButtonElement>('button.more');
      (button ?? addButtonRef.current)?.focus();
    }
  }, [view, items, status]);

  const activeItem = activeId === null ? null : items.find((item) => item.id === activeId) ?? null;
  const moreItem = moreMenu === null ? null : items.find((item) => item.id === moreMenu.itemId) ?? null;
  const draft = drafts[client];
  const entry = catalog?.[client] ?? null;
  const targetsForFile = entry && draft ? entry.targets[draft.file] ?? [] : [];

  const openNewForm = () => {
    if (!catalog) return;
    setMoreMenu(null);
    setAutoCopyId(null);
    resetNewForm(catalog, items);
    setActiveId(null);
    setView('form');
  };

  const backToList = () => {
    requestRef.current = null;
    setFormErrors({});
    pendingFocusRef.current = { kind: 'add' };
    setView('list');
  };

  const handleClientChange = (nextClient: SubscriptionClient) => {
    setClient(nextClient);
  };

  const handleFileChange = (nextFile: string) => {
    if (!entry) return;
    const targets = entry.targets[nextFile] ?? [];
    setDrafts((current) => ({
      ...current,
      [client]: { file: nextFile, target: targets[0] ?? '' },
    }));
  };

  const handleTargetChange = (nextTarget: string) => {
    setDrafts((current) => {
      const currentDraft = current[client];
      if (!currentDraft) return current;
      return { ...current, [client]: { ...currentDraft, target: nextTarget } };
    });
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingAction !== null || !catalog || !draft) return;
    const name = nameValue.trim();
    if (!name) {
      setFormErrors({ name: '请填写订阅名称' });
      nameInputRef.current?.focus();
      return;
    }
    if (name.length > 60) {
      setFormErrors({ name: '订阅名称不能超过 60 个字符' });
      nameInputRef.current?.focus();
      return;
    }
    if (!isValidRegionLimit(limitValue)) {
      setFormErrors({ form: '每地区上限必须为正整数' });
      return;
    }
    if (!draft.file || !draft.target) {
      setFormErrors({ form: '请选择模板文件与要替换的项' });
      return;
    }
    const input: ConfigSubscriptionInput = {
      name,
      client,
      file: draft.file,
      target: draft.target,
      limit: limitValue,
    };
    const signature = JSON.stringify(input);
    if (!requestRef.current || requestRef.current.signature !== signature) {
      requestRef.current = { signature, id: createRequestId() };
    }

    setPendingAction('save');
    setFormErrors({});
    try {
      const created = await api.create(input, requestRef.current.id);
      requestRef.current = null;
      const listData = await api.list();
      setItems(listData);
      setActiveId(null);
      pendingFocusRef.current = { kind: 'add' };
      setAutoCopyId(created.id);
      setView('list');
      feedback.notify('success', `已保存订阅「${created.name}」`);
    } catch (caught) {
      setFormErrors({ form: errorMessage(caught, '保存配置订阅失败，请保留输入后重试') });
    } finally {
      setPendingAction(null);
    }
  };

  const toggleMoreMenu = (anchor: HTMLElement, item: ConfigSubscription) => {
    if (moreMenu?.itemId === item.id) {
      setMoreMenu(null);
      return;
    }
    setAutoCopyId(null);
    setMoreMenu({ itemId: item.id, anchor });
  };

  const startRename = (item: ConfigSubscription) => {
    setMoreMenu(null);
    setAutoCopyId(null);
    setActiveId(item.id);
    setRenameValue(item.name);
    setRenameErrors({});
    setView('rename');
  };

  const cancelRename = () => {
    setRenameErrors({});
    pendingFocusRef.current = activeId ? { kind: 'row', id: activeId } : { kind: 'add' };
    setView('list');
  };

  const handleRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingAction !== null || !activeItem) return;
    const name = renameValue.trim();
    if (!name) {
      setRenameErrors({ name: '请填写订阅名称' });
      renameInputRef.current?.focus();
      return;
    }
    if (name.length > 60) {
      setRenameErrors({ name: '订阅名称不能超过 60 个字符' });
      renameInputRef.current?.focus();
      return;
    }
    setPendingAction('rename');
    setRenameErrors({});
    try {
      await api.rename(activeItem.id, name);
      const listData = await api.list();
      setItems(listData);
      pendingFocusRef.current = { kind: 'row', id: activeItem.id };
      feedback.notify('success', `已重命名为「${name}」`);
      setActiveId(null);
      setView('list');
    } catch (caught) {
      setRenameErrors({ form: errorMessage(caught, '重命名失败，请检查网络后重试') });
    } finally {
      setPendingAction(null);
    }
  };

  const startDelete = (item: ConfigSubscription) => {
    setMoreMenu(null);
    setAutoCopyId(null);
    setActiveId(item.id);
    setDeleteError('');
    setView('delete');
  };

  const cancelDelete = () => {
    setDeleteError('');
    pendingFocusRef.current = activeId ? { kind: 'row', id: activeId } : { kind: 'add' };
    setView('list');
  };

  const confirmDelete = async () => {
    if (pendingAction !== null || !activeItem) return;
    setPendingAction('delete');
    setDeleteError('');
    try {
      await api.remove(activeItem.id);
      const listData = await api.list();
      setItems(listData);
      feedback.notify('success', `已删除订阅「${activeItem.name}」`);
      setActiveId(null);
      setAutoCopyId(null);
      if (listData.length === 0 && catalog) {
        resetNewForm(catalog, []);
        setView('form');
      } else {
        pendingFocusRef.current = { kind: 'add' };
        setView('list');
      }
    } catch (caught) {
      setDeleteError(errorMessage(caught, '删除配置订阅失败，请检查网络后重试'));
    } finally {
      setPendingAction(null);
    }
  };

  const handleAutoCopyStart = useCallback(() => {
    setAutoCopyId(null);
  }, []);

  let heading = '配置订阅';
  if (view === 'form') heading = '新建配置订阅';
  else if (view === 'rename') heading = '重命名订阅';
  else if (view === 'delete') heading = '删除配置订阅';

  return (
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      className={
        view === 'form'
          ? 'dialog-subscriptions dialog-subscriptions-form'
          : 'dialog-subscriptions'
      }
    >
      <div className="dialog-head">
        {view === 'form' && items.length > 0 ? (
          <button
            type="button"
            className="plain config-back"
            aria-label="返回配置订阅列表"
            onClick={backToList}
            disabled={pendingAction !== null}
          >
            <ChevronLeftIcon />
          </button>
        ) : null}
        <h2 id={titleId} className="config-title">
          {heading}
          {view === 'list' && status === 'ready' ? (
            <span className="source-total">{items.length}</span>
          ) : null}
        </h2>
        {view === 'list' && status === 'ready' ? (
          <button
            ref={addButtonRef}
            type="button"
            className="strong"
            onClick={openNewForm}
            data-autofocus
          >
            <PlusIcon />
            新建订阅
          </button>
        ) : null}
        <button type="button" className="plain close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>

      {status === 'loading' ? (
        <p className="list-status" role="status">
          正在加载配置订阅…
        </p>
      ) : null}

      {status === 'error' ? (
        <div className="state-inline" role="alert">
          <p>无法加载配置订阅：{loadError}</p>
          <button type="button" className="strong" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : null}

      {status === 'ready' && view === 'list' ? (
        <>
          {items.length > 0 ? (
            <>
              <div className="config-row columns" aria-hidden="true">
                <span>订阅名称</span>
                <span>每地区上限</span>
                <span>操作</span>
              </div>
              <div className="config-list" ref={listRef}>
                {items.map((item) => (
                  <div key={item.id} className="config-row" data-config-id={item.id}>
                    <div className="config-info">
                      <strong title={item.name}>{item.name}</strong>
                      <small className="tiny wide">
                        {clientLabel(item.client)} · {item.file} · {item.target}
                      </small>
                      <small className="tiny compact">
                        {clientLabel(item.client)} · 每地区最多 {item.limit} 个
                      </small>
                    </div>
                    <span className="cap">{item.limit} 个</span>
                    <div className="ops">
                      <CopyButton
                        label="复制链接"
                        ariaLabel={`复制「${item.name}」的链接`}
                        title={`复制「${item.name}」的完整配置链接`}
                        className="config-copy"
                        getText={() => item.link}
                        autoCopy={item.id === autoCopyId}
                        onAutoCopyStart={handleAutoCopyStart}
                      />
                      <button
                        type="button"
                        className="plain more"
                        aria-label={`「${item.name}」的详情和操作`}
                        aria-expanded={moreMenu?.itemId === item.id}
                        aria-controls={moreMenuId}
                        onClick={(event) => toggleMoreMenu(event.currentTarget, item)}
                      >
                        <MoreIcon />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p className="source-empty">还没有配置订阅。</p>
          )}
          <p className="source-note">
            每份订阅保留自己的模板和地区上限，节点随检测结果自动更新。模拟接口：保存与复制仅用于演示。
          </p>
        </>
      ) : null}

      {status === 'ready' && view === 'form' ? (
        <form
          className="config-form"
          noValidate
          autoComplete="off"
          onSubmit={(event) => void handleSave(event)}
        >
          <div className="pair">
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
                maxLength={60}
                placeholder="例如 日常精简版"
                disabled={pendingAction !== null}
                aria-invalid={formErrors.name ? true : undefined}
                aria-describedby={formErrors.name ? nameErrorId : undefined}
              />
              {formErrors.name ? (
                <p id={nameErrorId} className="field-error" role="alert">
                  {formErrors.name}
                </p>
              ) : null}
            </div>
            <div className="cap-field">
              <span id={`${baseId}-cap-label`}>每个地区最多</span>
              <LimitMenu
                value={limitValue}
                onChange={setLimitValue}
                buttonLabel={`${limitValue} 个`}
                ariaLabel={`每个地区最多 ${limitValue} 个`}
                className="config-limit"
                disabled={pendingAction !== null}
              />
            </div>
          </div>

          <div className="selectapp" role="radiogroup" aria-label="客户端">
            <label>
              <input
                type="radio"
                name={`${baseId}-client`}
                value="clash"
                checked={client === 'clash'}
                onChange={() => handleClientChange('clash')}
                disabled={pendingAction !== null}
              />
              Clash
            </label>
            <label>
              <input
                type="radio"
                name={`${baseId}-client`}
                value="qx"
                checked={client === 'qx'}
                onChange={() => handleClientChange('qx')}
                disabled={pendingAction !== null}
              />
              Quantumult X
            </label>
          </div>

          {entry ? (
            <>
              <div className="doc">
                <strong>{draft?.file}</strong>
                <label className="file-picker">
                  更换文件
                  <select
                    aria-label="选择模板文件"
                    value={draft?.file ?? ''}
                    onChange={(event) => handleFileChange(event.target.value)}
                    disabled={pendingAction !== null}
                  >
                    {entry.files.map((file) => (
                      <option key={file} value={file}>
                        {file}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="caption">
                {client === 'clash'
                  ? '文件中的代理集合 · proxy-providers'
                  : '文件中的节点订阅 · server_remote'}
              </div>
              <div className="targets" role="radiogroup" aria-label="替换项">
                {targetsForFile.map((target) => (
                  <label key={target} className="choice">
                    <input
                      type="radio"
                      name={`${baseId}-target`}
                      value={target}
                      checked={draft?.target === target}
                      onChange={() => handleTargetChange(target)}
                      disabled={pendingAction !== null}
                    />
                    <bdi>{target}</bdi>
                    <span className="replace">替换为优选订阅</span>
                    <span className="keep">保留原地址</span>
                  </label>
                ))}
              </div>
              <div className="changes">
                仅替换「<span>{draft?.target}</span>」的地址，保留其他订阅、策略组、分流规则和 DNS。
                {client === 'qx' ? (
                  <span className="qx-note">QX 使用新模板时可能需要重新下载配置。</span>
                ) : null}
              </div>
            </>
          ) : null}

          {formErrors.form ? (
            <p className="form-error" role="alert">
              {formErrors.form}
            </p>
          ) : null}

          <button
            type="submit"
            className="strong generate-button"
            disabled={pendingAction !== null}
            aria-busy={pendingAction === 'save' || undefined}
          >
            {pendingAction === 'save' ? '正在保存…' : '保存并复制链接'}
          </button>
        </form>
      ) : null}

      {status === 'ready' && view === 'rename' && activeItem ? (
        <form
          className="config-edit"
          noValidate
          autoComplete="off"
          onSubmit={(event) => void handleRename(event)}
        >
          <div className="field-block">
            <label htmlFor={renameId}>订阅名称</label>
            <input
              ref={renameInputRef}
              id={renameId}
              type="text"
              value={renameValue}
              onChange={(event) => {
                setRenameValue(event.target.value);
                if (renameErrors.name) setRenameErrors((previous) => ({ ...previous, name: undefined }));
              }}
              maxLength={60}
              disabled={pendingAction !== null}
              aria-invalid={renameErrors.name ? true : undefined}
              aria-describedby={renameErrors.name ? renameErrorId : undefined}
            />
            {renameErrors.name ? (
              <p id={renameErrorId} className="field-error" role="alert">
                {renameErrors.name}
              </p>
            ) : null}
          </div>
          {renameErrors.form ? (
            <p className="form-error" role="alert">
              {renameErrors.form}
            </p>
          ) : null}
          <div className="source-footer">
            <button type="button" className="plain" onClick={cancelRename} disabled={pendingAction !== null}>
              取消
            </button>
            <button type="submit" className="strong" disabled={pendingAction !== null}>
              {pendingAction === 'rename' ? '正在保存…' : '保存'}
            </button>
          </div>
        </form>
      ) : null}

      {status === 'ready' && view === 'delete' && activeItem ? (
        <div className="config-delete">
          <p id={warningId} className="source-warning">
            确定删除「{activeItem.name}」吗？完整配置链接和专属节点订阅将同时失效，其他订阅不受影响。设备上已导入的节点可能仍会显示。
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
              disabled={pendingAction !== null}
            >
              取消
            </button>
            <button
              type="button"
              className="danger"
              aria-describedby={warningId}
              onClick={() => void confirmDelete()}
              disabled={pendingAction !== null}
            >
              {pendingAction === 'delete' ? '正在删除…' : '确认删除'}
            </button>
          </div>
        </div>
      ) : null}

      {moreMenu && moreItem ? (
        <Menu
          id={moreMenuId}
          label="订阅详情和操作"
          anchor={moreMenu.anchor}
          onClose={() => setMoreMenu(null)}
          className="config-more"
        >
          <div className="more-info">
            <strong>{moreItem.name}</strong>
            <small className="tiny">
              {clientLabel(moreItem.client)} · {moreItem.file} · {moreItem.target}
            </small>
            <small className="tiny">
              每地区最多 {moreItem.limit} 个 · 短编号 #{moreItem.shortId}
            </small>
            <small className="tiny">完整配置链接在点击「复制链接」时复制。</small>
          </div>
          <button type="button" className="menu-option" onClick={() => startRename(moreItem)}>
            重命名
          </button>
          <button
            type="button"
            className="menu-option remove"
            onClick={() => startDelete(moreItem)}
          >
            删除
          </button>
        </Menu>
      ) : null}
    </Dialog>
  );
}
