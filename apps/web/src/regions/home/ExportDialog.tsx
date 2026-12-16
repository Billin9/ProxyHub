import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { errorMessage } from '../../api/errors.ts';
import { CopyButton } from '../../components/CopyButton.tsx';
import { Dialog } from '../../components/Dialog.tsx';
import type { HomeApi, HomeNode, NodeExportInfo } from './api.ts';
import { QrCode } from './QrCode.tsx';

export interface ExportDialogProps {
  node: HomeNode;
  api: HomeApi;
  onClose: () => void;
}

/**
 * 小火箭导出弹窗：打开时签发（或复用）该节点的单节点链接，展示短编号；
 * 单节点订阅链接复制失败可重试同一地址，二维码内容在本地生成且不显示原始凭据。
 */
export function ExportDialog({ node, api, onClose }: ExportDialogProps) {
  const [info, setInfo] = useState<NodeExportInfo | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [showQr, setShowQr] = useState(false);
  const infoRef = useRef<NodeExportInfo | null>(null);
  const mountedRef = useRef(true);
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const qrId = `${baseId}-qr`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadInfo = useCallback(async () => {
    setStatus('loading');
    try {
      const data = await api.getNodeExport(node.id);
      if (!mountedRef.current) return;
      infoRef.current = data;
      setInfo(data);
      setStatus('ready');
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(errorMessage(caught, '无法生成单节点订阅'));
      setStatus('error');
    }
  }, [api, node.id]);

  useEffect(() => {
    void loadInfo();
  }, [loadInfo]);

  const resolveUrl = useCallback(() => {
    if (infoRef.current) return infoRef.current.url;
    return api.getNodeExport(node.id).then((data) => {
      infoRef.current = data;
      if (mountedRef.current) {
        setInfo(data);
        setStatus('ready');
      }
      return data.url;
    });
  }, [api, node.id]);

  const qrAvailable = Boolean(info?.qrAvailable && info.qrPayload);
  const qrDisabledReason =
    status === 'loading'
      ? '正在加载二维码内容…'
      : info?.qrUnavailableReason ?? node.shadowrocketDisabledReason ?? '当前节点不支持二维码导入';
  const exportDisabled = !node.shadowrocketAvailable;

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
      {status === 'ready' && info ? (
        <p className="tiny export-meta">
          短编号 #{info.shortId} · 来源 {info.sourceName}
        </p>
      ) : null}
      {exportDisabled ? (
        <p className="form-error" role="alert">
          {node.shadowrocketDisabledReason ?? '当前节点不支持导出到 Shadowrocket'}
        </p>
      ) : null}

      <div className="offer">
        <div>
          单节点订阅
          <span className="tiny">在手机上更新这条线路</span>
        </div>
        <CopyButton
          label="复制链接"
          ariaLabel={`复制「${node.name}」的单节点订阅链接`}
          getText={resolveUrl}
          disabled={exportDisabled}
        />
      </div>
      <div className="offer">
        <div>
          扫码导入
          <span className="tiny">保存当前节点配置</span>
        </div>
        {status === 'error' ? (
          <button type="button" className="strong" onClick={() => void loadInfo()}>
            重试
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setShowQr((current) => !current)}
            disabled={!qrAvailable}
            aria-expanded={showQr && qrAvailable}
            aria-controls={qrId}
            title={qrAvailable ? undefined : qrDisabledReason}
          >
            {showQr && qrAvailable ? '隐藏二维码' : '显示二维码'}
          </button>
        )}
      </div>
      {status === 'error' ? (
        <p className="form-error" role="alert">
          无法生成二维码：{error}
        </p>
      ) : null}
      {showQr && qrAvailable && info?.qrPayload ? (
        <div className="qr-panel" id={qrId}>
          <QrCode text={info.qrPayload} label={`「${node.name}」的导入二维码`} />
          <p className="tiny">二维码导入的是当前节点配置；客户端保存副本后无法撤回。</p>
        </div>
      ) : null}
      <p className="note">
        复制失败可重试同一地址，不会更换链接；仅切换首页地区上限不会撤销单节点链接。
      </p>
    </Dialog>
  );
}
