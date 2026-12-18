import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { isValidRegionLimit, type RegionLimit } from '@proxyhub/contracts';
import { errorMessage, isApiRequestError } from '../../api/errors.ts';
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
  ConfigTemplateInput,
  StoredTemplate,
  SubscriptionClient,
  SubscriptionsApi,
  TemplateCatalog,
  TemplatePreview,
} from './api.ts';

export interface SubscriptionsRegionProps {
  open: boolean;
  onClose: () => void;
  api: SubscriptionsApi;
  /** 新建表单默认带入的首页当前上限；表单内修改不回写首页。 */
  defaultLimit: RegionLimit;
}

type View = 'list' | 'form' | 'rename' | 'delete';
type PendingAction = 'save' | 'confirm' | 'rename' | 'delete' | null;
type FocusTarget = { kind: 'add' } | { kind: 'row'; id: string };

interface FormErrors {
  name?: string;
  target?: string;
  template?: string;
  form?: string;
}

interface TemplateDraft {
  kind: 'stored' | 'upload';
  templateVersionId: string | null;
  filename: string;
  content: string | null;
  preview: TemplatePreview | null;
  targetId: string | null;
  loading: boolean;
  error: string | null;
}

type ClientDrafts = Record<SubscriptionClient, TemplateDraft>;

interface PendingSave {
  signature: string;
  requestId: string;
  input: ConfigSubscriptionInput;
}

const MAX_NAME_LENGTH = 60;

function clientLabel(client: SubscriptionClient): string {
  return client === 'clash' ? 'Clash' : 'QX';
}

function emptyDraft(): TemplateDraft {
  return {
    kind: 'stored',
    templateVersionId: null,
    filename: '',
    content: null,
    preview: null,
    targetId: null,
    loading: false,
    error: null,
  };
}

/** 没有收到响应或服务端 5xx 时结果不确定，用同一请求标识核对；4xx 为明确失败。 */
function isAmbiguousSaveError(error: unknown): boolean {
  if (!isApiRequestError(error)) return true;
  return error.status === 408 || error.status >= 500 || error.code === 'INTERNAL_ERROR';
}

function applyTargetSelection(
  preview: TemplatePreview | null,
  targetId: string | null,
): TemplatePreview | null {
  if (!preview) return null;
  const selected = targetId
    ? preview.targets.find((target) => target.targetId === targetId) ?? null
    : null;
  return {
    ...preview,
    selectedTargetId: selected?.targetId ?? null,
    selectedTarget: selected,
  };
}

function draftFromStored(template: StoredTemplate, preferredTargetId: string | null): TemplateDraft {
  const preview = template.preview;
  const candidate =
    preferredTargetId && preview.targets.some((target) => target.targetId === preferredTargetId)
      ? preferredTargetId
      : preview.autoSelectedTargetId;
  return {
    kind: 'stored',
    templateVersionId: template.templateVersionId,
    filename: template.filename,
    content: null,
    preview,
    targetId: candidate ?? null,
    loading: false,
    error: null,
  };
}

function buildDraft(
  catalog: TemplateCatalog,
  items: readonly ConfigSubscription[],
  client: SubscriptionClient,
): TemplateDraft {
  const templates = catalog[client].templates;
  const last = items.find((item) => item.client === client);
  if (last) {
    const matched = templates.find((template) => template.templateVersionId === last.templateVersionId);
    if (matched) return draftFromStored(matched, last.targetId);
  }
  const first = templates[0];
  return first ? draftFromStored(first, null) : emptyDraft();
}

function buildDrafts(
  catalog: TemplateCatalog,
  items: readonly ConfigSubscription[],
): ClientDrafts {
  return {
    clash: buildDraft(catalog, items, 'clash'),
    qx: buildDraft(catalog, items, 'qx'),
  };
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('无法读取文件'));
    reader.readAsText(file);
  });
}

/**
 * 配置订阅业务区域（PH18）。以独立弹窗接入，只依赖 SubscriptionsApi；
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
  const [formErrors, setFormErrors] = useState<FormErrors>({});
  const [confirming, setConfirming] = useState(false);
  const [client, setClient] = useState<SubscriptionClient>('clash');
  const [limitValue, setLimitValue] = useState<RegionLimit>(defaultLimit);
  const [drafts, setDrafts] = useState<ClientDrafts>(() => ({
    clash: emptyDraft(),
    qx: emptyDraft(),
  }));
  const [renameValue, setRenameValue] = useState('');
  const [renameErrors, setRenameErrors] = useState<{ name?: string; form?: string }>({});
  const [deleteError, setDeleteError] = useState('');
  const [moreMenu, setMoreMenu] = useState<{ itemId: string; anchor: HTMLElement } | null>(null);
  const [autoCopyId, setAutoCopyId] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<{ itemId: string; failed: boolean } | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const pendingFocusRef = useRef<FocusTarget | null>(null);
  const pendingSaveRef = useRef<PendingSave | null>(null);
  const previewSeqRef = useRef<Record<SubscriptionClient, number>>({ clash: 0, qx: 0 });
  const aliveRef = useRef(true);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fileSelectRef = useRef<HTMLSelectElement>(null);
  const fileUploadRef = useRef<HTMLInputElement>(null);
  const targetGroupRef = useRef<HTMLDivElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const feedback = useFeedback();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const moreMenuId = `${baseId}-more`;
  const nameId = `${baseId}-name`;
  const renameId = `${baseId}-rename`;
  const warningId = `${baseId}-warning`;
  const nameErrorId = `${baseId}-name-error`;
  const renameErrorId = `${baseId}-rename-error`;
  const targetErrorId = `${baseId}-target-error`;
  const templateErrorId = `${baseId}-template-error`;
  const emptyTemplateId = `${baseId}-template-empty`;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const resetNewForm = useCallback(
    (catalogData: TemplateCatalog, listData: readonly ConfigSubscription[]) => {
      previewSeqRef.current.clash += 1;
      previewSeqRef.current.qx += 1;
      pendingSaveRef.current = null;
      setConfirming(false);
      setPendingAction(null);
      setClient('clash');
      setDrafts(buildDrafts(catalogData, listData));
      setNameValue('');
      setLimitValue(defaultLimit);
      setFormErrors({});
      setHighlightedId(null);
      setCopyNotice(null);
      setAutoCopyId(null);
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
      if (!aliveRef.current) return;
      setCatalog(catalogData);
      setItems(listData);
      setActiveId(null);
      setMoreMenu(null);
      if (listData.length === 0) {
        resetNewForm(catalogData, []);
        setView('form');
      } else {
        pendingFocusRef.current = { kind: 'add' };
        setView('list');
      }
      setStatus('ready');
    } catch (caught) {
      if (!aliveRef.current) return;
      setLoadError(errorMessage(caught, '无法加载配置订阅'));
      setStatus('error');
    }
  }, [api, resetNewForm]);

  useEffect(() => {
    void load();
  }, [load]);

  // 另一个标签页的新增、删除或改名在窗口重新获得焦点时同步，不使用整表写回。
  useEffect(() => {
    if (status !== 'ready' || view !== 'list') return undefined;
    const refresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void api
        .list()
        .then((listData) => {
          if (aliveRef.current) setItems(listData);
        })
        .catch(() => undefined);
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [api, status, view]);

  useEffect(() => {
    if (status !== 'ready') return;
    if (view === 'form') {
      if (confirming) {
        confirmButtonRef.current?.focus({ preventScroll: true });
      } else if (formErrors.form) {
        saveButtonRef.current?.focus({ preventScroll: true });
      } else {
        nameInputRef.current?.focus();
      }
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
  }, [view, items, status, confirming, formErrors.form]);

  const activeItem = activeId === null ? null : items.find((item) => item.id === activeId) ?? null;
  const moreItem = moreMenu === null ? null : items.find((item) => item.id === moreMenu.itemId) ?? null;
  const copyNoticeItem =
    copyNotice === null ? null : items.find((item) => item.id === copyNotice.itemId) ?? null;
  const entry = catalog?.[client] ?? null;
  const draft = drafts[client];
  const selectedPreview = draft?.preview ? applyTargetSelection(draft.preview, draft.targetId) : null;
  const selectedTarget = selectedPreview?.selectedTarget ?? null;
  const templateError = draft?.error ?? formErrors.template ?? '';
  const showEmptyTemplateHint =
    entry?.templates.length === 0 && draft?.kind === 'stored' && !templateError;
  const locked = pendingAction !== null || confirming;

  const refreshList = useCallback(async () => {
    try {
      const listData = await api.list();
      if (aliveRef.current) setItems(listData);
    } catch {
      // 保留当前列表，避免覆盖已显示的内容
    }
  }, [api]);

  const openNewForm = () => {
    if (!catalog) return;
    setMoreMenu(null);
    resetNewForm(catalog, items);
    setActiveId(null);
    setView('form');
  };

  const backToList = () => {
    if (pendingAction !== null) return;
    pendingSaveRef.current = null;
    setConfirming(false);
    setFormErrors({});
    setAutoCopyId(null);
    setCopyNotice(null);
    setHighlightedId(null);
    pendingFocusRef.current = { kind: 'add' };
    setView('list');
    void refreshList();
  };

  const handleClientChange = (nextClient: SubscriptionClient) => {
    if (locked) return;
    setClient(nextClient);
    setFormErrors((previous) => ({
      ...previous,
      target: undefined,
      template: undefined,
      form: undefined,
    }));
  };

  const handleStoredTemplateChange = (nextTemplateId: string) => {
    if (locked) return;
    const template = entry?.templates.find(
      (item) => item.templateVersionId === nextTemplateId,
    );
    if (!template) return;
    previewSeqRef.current[client] += 1;
    setDrafts((current) => ({
      ...current,
      [client]: draftFromStored(template, null),
    }));
    setFormErrors((previous) => ({
      ...previous,
      target: undefined,
      template: undefined,
      form: undefined,
    }));
  };

  const handleUploadFile = async (file: File) => {
    if (locked) return;
    const targetClient = client;
    const seq = (previewSeqRef.current[targetClient] += 1);
    const filename = file.name || '模板文件';
    setDrafts((current) => ({
      ...current,
      [targetClient]: {
        kind: 'upload',
        templateVersionId: null,
        filename,
        content: null,
        preview: null,
        targetId: null,
        loading: true,
        error: null,
      },
    }));
    setFormErrors((previous) => ({
      ...previous,
      target: undefined,
      template: undefined,
      form: undefined,
    }));
    try {
      const content = await readFileText(file);
      const preview = await api.previewTemplate({
        kind: 'upload',
        client: targetClient,
        filename,
        content,
      });
      if (!aliveRef.current || previewSeqRef.current[targetClient] !== seq) return;
      setDrafts((current) => ({
        ...current,
        [targetClient]: {
          kind: 'upload',
          templateVersionId: null,
          filename,
          content,
          preview,
          targetId: preview.autoSelectedTargetId,
          loading: false,
          error: null,
        },
      }));
    } catch (caught) {
      if (!aliveRef.current || previewSeqRef.current[targetClient] !== seq) return;
      setDrafts((current) => ({
        ...current,
        [targetClient]: {
          kind: 'upload',
          templateVersionId: null,
          filename,
          content: null,
          preview: null,
          targetId: null,
          loading: false,
          error: errorMessage(caught, '无法解析模板文件'),
        },
      }));
    }
  };

  const handleTargetChange = (nextTargetId: string) => {
    if (locked) return;
    setDrafts((current) => {
      const currentDraft = current[client];
      if (!currentDraft?.preview?.targets.some((target) => target.targetId === nextTargetId)) {
        return current;
      }
      return { ...current, [client]: { ...currentDraft, targetId: nextTargetId } };
    });
    if (formErrors.target) {
      setFormErrors((previous) => ({ ...previous, target: undefined }));
    }
  };

  const runCreate = async (pending: PendingSave, mode: 'save' | 'confirm') => {
    setPendingAction(mode);
    setFormErrors((previous) => ({ ...previous, form: undefined, template: undefined }));
    try {
      const created = await api.create(pending.input, pending.requestId);
      if (!aliveRef.current) return;
      pendingSaveRef.current = null;
      setConfirming(false);
      let listData: ConfigSubscription[];
      try {
        listData = await api.list();
      } catch {
        listData = [created, ...items.filter((item) => item.id !== created.id)];
      }
      try {
        const catalogData = await api.getTemplateCatalog();
        if (aliveRef.current) setCatalog(catalogData);
      } catch {
        // 列表仍可显示已保存记录；下次打开会重新读取模板目录
      }
      if (!aliveRef.current) return;
      setItems(listData);
      setActiveId(null);
      setMoreMenu(null);
      setHighlightedId(created.id);
      setAutoCopyId(created.id);
      setCopyNotice({ itemId: created.id, failed: false });
      pendingFocusRef.current = { kind: 'row', id: created.id };
      setView('list');
      feedback.notify('success', `已保存订阅「${created.name}」#${created.shortId}`);
    } catch (caught) {
      if (!aliveRef.current) return;
      if (isAmbiguousSaveError(caught)) {
        setConfirming(true);
        setFormErrors({});
      } else {
        setConfirming(false);
        setFormErrors({ form: errorMessage(caught, '保存配置订阅失败，请保留输入后重试') });
      }
    } finally {
      if (aliveRef.current) setPendingAction(null);
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingAction !== null || confirming || !catalog || !draft) return;
    const name = nameValue.trim();
    const errors: FormErrors = {};
    if (!name) errors.name = '请填写订阅名称';
    else if (name.length > MAX_NAME_LENGTH) {
      errors.name = `订阅名称不能超过 ${MAX_NAME_LENGTH} 个字符`;
    } else if (/[\u0000-\u001f\u007f]/.test(name)) {
      errors.name = '订阅名称包含无效字符';
    }
    if (!isValidRegionLimit(limitValue)) errors.form = '每地区上限必须为正整数';
    if (draft.loading) errors.template = '正在解析模板，请稍候';
    else if (draft.error) errors.template = draft.error;
    else if (!draft.preview) errors.template = '请先上传有效的模板文件';
    else if (
      !draft.targetId ||
      !draft.preview.targets.some((target) => target.targetId === draft.targetId)
    ) {
      errors.target = '请选择要替换的项';
    }

    if (errors.name || errors.form || errors.template || errors.target) {
      setFormErrors(errors);
      if (errors.name) nameInputRef.current?.focus();
      else if (errors.target) {
        targetGroupRef.current?.querySelector<HTMLInputElement>('input[type="radio"]')?.focus();
      } else if (errors.template) {
        (fileSelectRef.current ?? fileUploadRef.current)?.focus();
      }
      return;
    }
    if (!draft.preview || !draft.targetId) return;

    const template: ConfigTemplateInput =
      draft.kind === 'stored'
        ? { kind: 'stored', templateVersionId: draft.templateVersionId ?? '' }
        : { kind: 'upload', filename: draft.filename, content: draft.content ?? '' };
    const input: ConfigSubscriptionInput = {
      name,
      client,
      template,
      targetId: draft.targetId,
      limit: limitValue,
    };
    const signature = JSON.stringify(input);
    let pending = pendingSaveRef.current;
    if (!pending || pending.signature !== signature) {
      pending = { signature, requestId: createRequestId(), input };
    } else {
      pending = { ...pending, input };
    }
    pendingSaveRef.current = pending;
    await runCreate(pending, 'save');
  };

  const handleConfirmSave = async () => {
    if (pendingAction !== null) return;
    const pending = pendingSaveRef.current;
    if (!pending) {
      setConfirming(false);
      return;
    }
    await runCreate(pending, 'confirm');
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
    setCopyNotice(null);
    setHighlightedId(null);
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
    if (name.length > MAX_NAME_LENGTH) {
      setRenameErrors({ name: `订阅名称不能超过 ${MAX_NAME_LENGTH} 个字符` });
      renameInputRef.current?.focus();
      return;
    }
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      setRenameErrors({ name: '订阅名称包含无效字符' });
      renameInputRef.current?.focus();
      return;
    }
    const renaming = activeItem;
    setPendingAction('rename');
    setRenameErrors({});
    try {
      const updated = await api.rename(renaming.id, name);
      if (!aliveRef.current) return;
      let listData: ConfigSubscription[];
      try {
        listData = await api.list();
      } catch {
        listData = items.map((item) => (item.id === updated.id ? updated : item));
      }
      if (!aliveRef.current) return;
      setItems(listData);
      pendingFocusRef.current = { kind: 'row', id: renaming.id };
      feedback.notify('success', `已重命名为「${name}」#${renaming.shortId}`);
      setActiveId(null);
      setView('list');
    } catch (caught) {
      if (!aliveRef.current) return;
      setRenameErrors({ form: errorMessage(caught, '重命名失败，请检查网络后重试') });
    } finally {
      if (aliveRef.current) setPendingAction(null);
    }
  };

  const startDelete = (item: ConfigSubscription) => {
    setMoreMenu(null);
    setAutoCopyId(null);
    setCopyNotice(null);
    setHighlightedId(null);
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
    const deleting = activeItem;
    setPendingAction('delete');
    setDeleteError('');
    try {
      await api.remove(deleting.id);
      if (!aliveRef.current) return;
      let listData: ConfigSubscription[];
      try {
        listData = await api.list();
      } catch {
        listData = items.filter((item) => item.id !== deleting.id);
      }
      if (!aliveRef.current) return;
      setItems(listData);
      setCopyNotice((current) => (current?.itemId === deleting.id ? null : current));
      feedback.notify('success', `已删除订阅「${deleting.name}」#${deleting.shortId}`);
      setActiveId(null);
      setAutoCopyId(null);
      setHighlightedId(null);
      if (listData.length === 0 && catalog) {
        resetNewForm(catalog, []);
        setView('form');
      } else {
        pendingFocusRef.current = { kind: 'add' };
        setView('list');
      }
    } catch (caught) {
      if (!aliveRef.current) return;
      setDeleteError(errorMessage(caught, '删除配置订阅失败，请检查网络后重试'));
    } finally {
      if (aliveRef.current) setPendingAction(null);
    }
  };

  const handleAutoCopyStart = useCallback(() => {
    setAutoCopyId(null);
  }, []);

  const handleCopied = useCallback((itemId: string) => {
    setCopyNotice((current) => (current?.itemId === itemId ? null : current));
  }, []);

  const handleFailed = useCallback((itemId: string) => {
    setCopyNotice((current) =>
      current?.itemId === itemId ? { itemId, failed: true } : current,
    );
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
          {copyNotice?.failed && copyNoticeItem ? (
            <div className="post-save-notice" role="alert">
              <p>
                订阅「{copyNoticeItem.name}」#{copyNoticeItem.shortId} 已保存，但复制链接失败。请点击该行的「复制失败，重试」再次复制同一地址。
              </p>
            </div>
          ) : null}
          {items.length > 0 ? (
            <>
              <div className="config-row columns" aria-hidden="true">
                <span>订阅名称</span>
                <span>每地区上限</span>
                <span>操作</span>
              </div>
              <div className="config-list" ref={listRef}>
                {items.map((item) => (
                  <div
                    key={item.id}
                    className={highlightedId === item.id ? 'config-row is-new' : 'config-row'}
                    data-config-id={item.id}
                  >
                    <div className="config-info">
                      <strong title={item.name}>
                        <span className="config-name">{item.name}</span>
                        <span className="config-short-id">#{item.shortId}</span>
                      </strong>
                      <small className="tiny wide">
                        {clientLabel(item.client)} · {item.file} · {item.targetLabel}
                      </small>
                      <small className="tiny compact">
                        {clientLabel(item.client)} · 每地区最多 {item.limit} 个
                      </small>
                    </div>
                    <span className="cap">{item.limit} 个</span>
                    <div className="ops">
                      <CopyButton
                        label="复制链接"
                        ariaLabel={`复制「${item.name}」#${item.shortId} 的链接`}
                        title={`复制「${item.name}」的完整配置链接`}
                        className="config-copy"
                        getText={() => item.link}
                        autoCopy={item.id === autoCopyId}
                        onAutoCopyStart={handleAutoCopyStart}
                        onCopied={() => handleCopied(item.id)}
                        onFailed={() => handleFailed(item.id)}
                      />
                      <button
                        type="button"
                        className="plain more"
                        aria-label={`「${item.name}」#${item.shortId} 的详情和操作`}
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
            每份订阅保留自己的模板和地区上限，节点随检测结果自动更新。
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
                maxLength={MAX_NAME_LENGTH}
                placeholder="例如 日常精简版"
                disabled={locked}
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
                disabled={locked}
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
                disabled={locked}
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
                disabled={locked}
              />
              Quantumult X
            </label>
          </div>

          {entry && draft ? (
            <>
              <div className="doc">
                <div className="doc-file">
                  <strong>{draft.filename || '未选择模板'}</strong>
                  {draft.kind === 'upload' ? (
                    <small className="tiny">本次上传 · 仅用于当前新订阅</small>
                  ) : null}
                </div>
                <div className="doc-actions">
                  {entry.templates.length > 0 ? (
                    <label className="file-picker">
                      更换文件
                      <select
                        ref={fileSelectRef}
                        aria-label="选择模板文件"
                        value={draft.kind === 'stored' ? draft.templateVersionId ?? '' : ''}
                        onChange={(event) => handleStoredTemplateChange(event.target.value)}
                        disabled={locked}
                        aria-describedby={templateError ? templateErrorId : undefined}
                      >
                        {draft.kind === 'upload' ? (
                          <option value="">当前上传：{draft.filename}</option>
                        ) : null}
                        {entry.templates.map((template) => (
                          <option key={template.templateVersionId} value={template.templateVersionId}>
                            {template.filename}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <label className="file-picker upload-picker">
                    上传新文件
                    <input
                      ref={fileUploadRef}
                      type="file"
                      aria-label="上传模板文件"
                      aria-describedby={
                        templateError ? templateErrorId : showEmptyTemplateHint ? emptyTemplateId : undefined
                      }
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = '';
                        if (file) void handleUploadFile(file);
                      }}
                      disabled={locked}
                    />
                  </label>
                </div>
              </div>

              {showEmptyTemplateHint ? (
                <p id={emptyTemplateId} className="template-status">
                  暂无已保存模板，请上传模板文件
                </p>
              ) : null}
              {draft.loading ? (
                <p className="template-status" role="status">
                  正在解析模板…
                </p>
              ) : null}
              {templateError ? (
                <p id={templateErrorId} className="field-error" role="alert">
                  {templateError}
                </p>
              ) : null}

              {selectedPreview ? (
                <>
                  <div className="caption">
                    {client === 'clash'
                      ? '文件中的代理集合 · proxy-providers'
                      : '文件中的节点订阅 · server_remote'}
                    <span className="target-mode">
                      {selectedPreview.selectionMode === 'auto_select'
                        ? '仅有一个可替换来源，已自动选中。'
                        : `共 ${selectedPreview.targetCount} 个可替换来源，请单选一项替换，其余保留原地址。`}
                    </span>
                  </div>
                  <div
                    ref={targetGroupRef}
                    className="targets"
                    role="radiogroup"
                    aria-label="替换项"
                    aria-describedby={formErrors.target ? targetErrorId : undefined}
                  >
                    {selectedPreview.targets.map((target) => (
                      <label key={target.targetId} className="choice">
                        <input
                          type="radio"
                          name={`${baseId}-target`}
                          value={target.targetId}
                          checked={draft.targetId === target.targetId}
                          onChange={() => handleTargetChange(target.targetId)}
                          disabled={locked}
                        />
                        <span className="choice-main">
                          <bdi>{target.label}</bdi>
                          <code className="masked-domain">{target.maskedDomain}</code>
                        </span>
                        <span className="replace">替换为优选订阅</span>
                        <span className="keep">保留原地址</span>
                      </label>
                    ))}
                  </div>
                  {formErrors.target ? (
                    <p id={targetErrorId} className="field-error" role="alert">
                      {formErrors.target}
                    </p>
                  ) : null}

                  <div className="template-preview" role="group" aria-label="脱敏预览">
                    <div className="preview-head">脱敏预览</div>
                    <div className="preview-row">
                      <span>模板版本</span>
                      <span>
                        <bdi>{selectedPreview.version.filename ?? draft.filename}</bdi> ·{' '}
                        <code>{selectedPreview.version.sha256.slice(0, 12)}</code>
                      </span>
                    </div>
                    <div className="preview-row">
                      <span>保留来源</span>
                      <span>
                        共 {selectedPreview.sourceCount} 个远程来源，保留{' '}
                        {selectedPreview.preservedSourceCount} 个
                      </span>
                    </div>
                    <div className="preview-row">
                      <span>替换目标</span>
                      <span>
                        {selectedTarget ? (
                          <>
                            <bdi>{selectedTarget.label}</bdi> ·{' '}
                            <code className="masked-domain">{selectedTarget.maskedDomain}</code>
                          </>
                        ) : (
                          '尚未选择要替换的来源'
                        )}
                      </span>
                    </div>
                  </div>

                  <div className="changes">
                    {selectedTarget ? (
                      <>
                        仅替换「<span>{selectedTarget.label}</span>」的地址（
                        <code className="masked-domain">{selectedTarget.maskedDomain}</code>
                        ），其余备用源、名称、参数、注释、策略组、分流规则和 DNS 逐字保留。
                      </>
                    ) : (
                      <>请选择一个要替换的来源；只替换选中项的地址，其余内容逐字保留。</>
                    )}
                    <span className="backup-note">
                      未被选中的备用源仍保留原地址，可能带入未筛选节点；每地区上限仅适用于 ProxyHub 输出。
                    </span>
                  </div>
                </>
              ) : null}

              <div className="template-notes">
                <p>
                  此处选择的模板仅用于当前新订阅。已保存的订阅继续使用原模板版本，客户端要使用新版模板需重新导入新的配置链接，导入前请先备份。
                </p>
                {client === 'qx' ? (
                  <p className="qx-note">QX 使用新模板时可能需要手动重新下载配置。</p>
                ) : null}
              </div>
            </>
          ) : null}

          {formErrors.form ? (
            <p className="form-error" role="alert">
              {formErrors.form}
            </p>
          ) : null}

          {confirming ? (
            <div className="form-confirm">
              <p className="confirm-text" role="status">
                <strong>正在确认保存结果</strong>
                <span>
                  未收到保存响应，输入已保留。将使用同一操作标识和请求内容核对，已保存的订阅不会重复创建；请检查网络后重试确认，或关闭后在列表中查看。
                </span>
              </p>
              <button
                ref={confirmButtonRef}
                type="button"
                className="strong generate-button"
                onClick={() => void handleConfirmSave()}
                disabled={pendingAction !== null}
                aria-busy={pendingAction === 'confirm' || undefined}
              >
                {pendingAction === 'confirm' ? '正在确认…' : '确认保存结果'}
              </button>
            </div>
          ) : (
            <button
              ref={saveButtonRef}
              type="submit"
              className="strong generate-button"
              disabled={pendingAction !== null || draft?.loading}
              aria-busy={pendingAction === 'save' || undefined}
            >
              {pendingAction === 'save' ? '正在保存…' : '保存并复制链接'}
            </button>
          )}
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
                if (renameErrors.name) {
                  setRenameErrors((previous) => ({ ...previous, name: undefined }));
                }
              }}
              maxLength={MAX_NAME_LENGTH}
              disabled={pendingAction !== null}
              aria-invalid={renameErrors.name ? true : undefined}
              aria-describedby={renameErrors.name ? renameErrorId : undefined}
            />
            {renameErrors.name ? (
              <p id={renameErrorId} className="field-error" role="alert">
                {renameErrors.name}
              </p>
            ) : null}
            <p className="field-hint">
              仅修改显示名称；完整配置链接保持不变（短编号 #{activeItem.shortId}）。
            </p>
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
            确定删除「{activeItem.name}」#{activeItem.shortId} 吗？完整配置链接和专属节点订阅将同时失效，其他订阅不受影响。设备上已导入的节点可能仍会显示，无法远程清除。
          </p>
          <p className="field-hint">
            {clientLabel(activeItem.client)} · {activeItem.file} · {activeItem.targetLabel} · 每地区最多{' '}
            {activeItem.limit} 个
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
            <strong>
              {moreItem.name} <span className="config-short-id">#{moreItem.shortId}</span>
            </strong>
            <small className="tiny">短编号 #{moreItem.shortId}</small>
            <small className="tiny">
              {clientLabel(moreItem.client)} · {moreItem.file} · {moreItem.targetLabel}
            </small>
            <small className="tiny">
              每地区最多 {moreItem.limit} 个 · 脱敏域名 {moreItem.maskedDomain}
            </small>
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
