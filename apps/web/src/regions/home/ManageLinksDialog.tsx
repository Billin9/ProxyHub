import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { errorMessage } from '../../api/errors.ts';
import { CopyButton } from '../../components/CopyButton.tsx';
import { Dialog } from '../../components/Dialog.tsx';
import { useFeedback } from '../../components/Feedback.tsx';
import type {
  ClientKind,
  HomeApi,
  IssuedLink,
  IssuedNodeLink,
  IssuedQuickLink,
} from './api.ts';

export interface ManageLinksDialogProps {
  api: HomeApi;
  onClose: () => void;
}

function quickClientLabel(client: ClientKind): string {
  return client === 'clash' ? 'Clash Provider' : 'QX Server Remote';
}

function isQuickLink(link: IssuedLink): link is IssuedQuickLink {
  return link.kind === 'quick_provider' || link.kind === 'quick_server_remote';
}

function isNodeLink(link: IssuedLink): link is IssuedNodeLink {
  return link.kind === 'shadowrocket_node';
}

/**
 * 「管理链接」弹窗：按已签发且仍有效的记录展示快捷节点订阅与小火箭单节点订阅，
 * 与首页当前筛选数量无关；复制失败重试同一地址，撤销按记录编号确认，取消不改变任何地址。
 */
export function ManageLinksDialog({ api, onClose }: ManageLinksDialogProps) {
  const [links, setLinks] = useState<IssuedLink[] | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [confirmTarget, setConfirmTarget] = useState<IssuedLink | null>(null);
  const [pending, setPending] = useState(false);
  const [revokeError, setRevokeError] = useState('');
  const pendingFocusRef = useRef<{ linkId: string } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const feedback = useFeedback();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const quickHeadingId = `${baseId}-quick`;
  const nodeHeadingId = `${baseId}-node`;
  const warningId = `${baseId}-warning`;

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      const list = await api.listLinks();
      setLinks(list);
      setStatus('ready');
    } catch (caught) {
      setLoadError(errorMessage(caught, '无法加载已发链接'));
      setStatus('error');
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (confirmTarget) {
      cancelRef.current?.focus({ preventScroll: true });
    }
  }, [confirmTarget]);

  useEffect(() => {
    if (status !== 'ready' || confirmTarget !== null) return;
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-link-id]') ?? [],
    );
    const row = rows.find((element) => element.dataset.linkId === target.linkId);
    const button = row?.querySelector<HTMLButtonElement>('button[data-action="revoke"]');
    (button ?? closeRef.current)?.focus({ preventScroll: true });
  }, [status, confirmTarget, links]);

  const startRevoke = (link: IssuedLink) => {
    setRevokeError('');
    setConfirmTarget(link);
  };

  const cancelRevoke = () => {
    if (pending || !confirmTarget) return;
    pendingFocusRef.current = { linkId: confirmTarget.id };
    setRevokeError('');
    setConfirmTarget(null);
  };

  const confirmRevoke = async () => {
    if (!confirmTarget || pending) return;
    setPending(true);
    setRevokeError('');
    try {
      await api.revokeLink(confirmTarget.id);
      const revoked = confirmTarget;
      setLinks((current) =>
        current ? current.filter((link) => link.id !== revoked.id) : current,
      );
      feedback.notify('success', `已撤销 #${revoked.shortId} 的链接`);
      pendingFocusRef.current = { linkId: revoked.id };
      setConfirmTarget(null);
    } catch (caught) {
      setRevokeError(errorMessage(caught, '撤销链接失败，请检查网络后重试'));
    } finally {
      setPending(false);
    }
  };

  const quickLinks = (links ?? []).filter(isQuickLink);
  const nodeLinks = (links ?? []).filter(isNodeLink);

  if (confirmTarget) {
    const quick = isQuickLink(confirmTarget);
    return (
      <Dialog labelledBy={titleId} onClose={onClose} className="dialog-links">
        <div className="dialog-head">
          <h2 id={titleId}>撤销链接</h2>
          <button
            type="button"
            className="plain close"
            aria-label="关闭"
            onClick={onClose}
            disabled={pending}
          >
            ×
          </button>
        </div>
        <p id={warningId} className="source-warning">
          {quick
            ? `确定撤销 ${quickClientLabel(confirmTarget.client)} 快捷节点订阅吗？`
            : `确定撤销「${confirmTarget.nodeName}」的小火箭单节点订阅吗？`}
        </p>
        <dl className="result-list link-detail">
          {quick ? (
            <>
              <div>
                <dt>客户端</dt>
                <dd>{quickClientLabel(confirmTarget.client)}</dd>
              </div>
              <div>
                <dt>每地区上限</dt>
                <dd>{confirmTarget.regionLimit} 个</dd>
              </div>
              <div>
                <dt>短编号</dt>
                <dd>#{confirmTarget.shortId}</dd>
              </div>
            </>
          ) : (
            <>
              <div>
                <dt>来源</dt>
                <dd>{confirmTarget.sourceName}</dd>
              </div>
              <div>
                <dt>节点</dt>
                <dd>{confirmTarget.nodeName}</dd>
              </div>
              <div>
                <dt>短编号</dt>
                <dd>#{confirmTarget.shortId}</dd>
              </div>
            </>
          )}
        </dl>
        <p className="tiny link-confirm-note">
          撤销后原地址立即失效，其他已发地址与首页当前上限不受影响；
          {quick ? '需要再次使用时重新复制会生成新地址。' : '该节点仍可重新生成新的地址。'}
        </p>
        {revokeError ? (
          <p className="form-error" role="alert">
            {revokeError}
          </p>
        ) : null}
        <div className="source-footer">
          <button
            ref={cancelRef}
            type="button"
            className="plain"
            onClick={cancelRevoke}
            disabled={pending}
          >
            取消
          </button>
          <button
            type="button"
            className="danger"
            aria-describedby={warningId}
            onClick={() => void confirmRevoke()}
            disabled={pending}
          >
            {pending ? '正在撤销…' : '确认撤销'}
          </button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="dialog-links">
      <div className="dialog-head">
        <h2 id={titleId}>管理链接</h2>
        <button ref={closeRef} type="button" className="plain close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="text dialog-intro">
        这里列出已签发且仍有效的记录，与首页当前地区上限无关。列表按记录编号核对当前资格，不按排名位置撤销；撤销后原地址立即失效。
      </p>

      {status === 'loading' ? (
        <p className="list-status" role="status">
          正在加载已发链接…
        </p>
      ) : null}

      {status === 'error' ? (
        <div className="state-inline" role="alert">
          <p>无法加载已发链接：{loadError}</p>
          <button type="button" className="strong" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : null}

      {status === 'ready' ? (
        <div ref={listRef}>
          <section className="link-section" aria-labelledby={quickHeadingId}>
            <h3 id={quickHeadingId}>快捷节点订阅</h3>
            {quickLinks.length > 0 ? (
              <ul className="link-list">
                {quickLinks.map((link) => (
                  <li key={link.id} className="link-row" data-link-id={link.id}>
                    <div className="link-info">
                      <strong>{quickClientLabel(link.client)}</strong>
                      <span className="tiny">
                        每地区最多 {link.regionLimit} 个 · 短编号 #{link.shortId}
                      </span>
                    </div>
                    <div className="link-actions">
                      <CopyButton
                        label="复制链接"
                        ariaLabel={`复制 #${link.shortId} 的链接`}
                        title={`复制 ${quickClientLabel(link.client)} 快捷地址（#${link.shortId}）`}
                        className="link-copy"
                        getText={() => link.url}
                      />
                      <button
                        type="button"
                        className="plain unlink"
                        data-action="revoke"
                        aria-label={`撤销 #${link.shortId} 的链接`}
                        onClick={() => startRevoke(link)}
                      >
                        撤销
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="source-empty">还没有签发的快捷节点订阅。</p>
            )}
          </section>

          <section className="link-section" aria-labelledby={nodeHeadingId}>
            <h3 id={nodeHeadingId}>小火箭</h3>
            {nodeLinks.length > 0 ? (
              <ul className="link-list">
                {nodeLinks.map((link) => (
                  <li key={link.id} className="link-row" data-link-id={link.id}>
                    <div className="link-info">
                      <strong>{link.nodeName}</strong>
                      <span className="tiny">
                        来源：{link.sourceName} · 短编号 #{link.shortId}
                      </span>
                    </div>
                    <div className="link-actions">
                      <CopyButton
                        label="复制链接"
                        ariaLabel={`复制 #${link.shortId} 的链接`}
                        title={`复制「${link.nodeName}」的单节点订阅（#${link.shortId}）`}
                        className="link-copy"
                        getText={() => link.url}
                      />
                      <button
                        type="button"
                        className="plain unlink"
                        data-action="revoke"
                        aria-label={`撤销 #${link.shortId} 的链接`}
                        onClick={() => startRevoke(link)}
                      >
                        撤销
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="source-empty">还没有签发的小火箭单节点订阅。</p>
            )}
          </section>

          <p className="source-note">
            快捷节点订阅按客户端与上限复用有效地址；小火箭链接仅因首页上限隐藏时仍保持有效，节点失去发布资格或主动撤销后永久失效。
          </p>
        </div>
      ) : null}
    </Dialog>
  );
}
