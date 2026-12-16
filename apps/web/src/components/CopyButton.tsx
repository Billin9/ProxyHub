import { useCallback, useEffect, useRef, useState } from 'react';
import { copyText } from '../lib/clipboard.ts';
import { useFeedback } from './Feedback.tsx';
import { CopyIcon } from './Icons.tsx';

export interface CopyButtonProps {
  label: string;
  /** 点击时获取待复制文本；失败重试会再次调用，调用方应返回同一地址。 */
  getText: () => string | Promise<string>;
  ariaLabel?: string;
  title?: string;
  className?: string;
  disabled?: boolean;
  /** 挂载后自动复制一次，用于「保存并复制链接」。 */
  autoCopy?: boolean;
  onAutoCopyStart?: () => void;
  onCopied?: (text: string) => void;
  onFailed?: (error: unknown) => void;
}

type CopyStatus = 'idle' | 'copying' | 'copied' | 'failed';

/**
 * 统一复制按钮：成功原位短暂显示「已复制」；失败显示「复制失败，重试」，
 * 再次点击重试同一地址（不生成新地址）。结果同时通过全局状态反馈播报。
 */
export function CopyButton({
  label,
  getText,
  ariaLabel,
  title,
  className,
  disabled = false,
  autoCopy = false,
  onAutoCopyStart,
  onCopied,
  onFailed,
}: CopyButtonProps) {
  const [status, setStatus] = useState<CopyStatus>('idle');
  const statusRef = useRef<CopyStatus>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoStartedRef = useRef(false);
  const feedback = useFeedback();

  const getTextRef = useRef(getText);
  getTextRef.current = getText;
  const onCopiedRef = useRef(onCopied);
  onCopiedRef.current = onCopied;
  const onFailedRef = useRef(onFailed);
  onFailedRef.current = onFailed;
  const feedbackRef = useRef(feedback);
  feedbackRef.current = feedback;

  const setStatusBoth = useCallback((next: CopyStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  const handleCopy = useCallback(async () => {
    if (statusRef.current === 'copying' || statusRef.current === 'copied') return;
    clearTimer();
    setStatusBoth('copying');
    const name = ariaLabel ?? label;
    try {
      const text = await getTextRef.current();
      await copyText(text);
      if (!mountedRef.current) return;
      setStatusBoth('copied');
      onCopiedRef.current?.(text);
      feedbackRef.current.notify('success', `${name}：已复制`);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setStatusBoth('idle');
      }, 1600);
    } catch (error) {
      if (!mountedRef.current) return;
      setStatusBoth('failed');
      onFailedRef.current?.(error);
      feedbackRef.current.notify('error', `${name}：复制失败，请重试`);
    }
  }, [ariaLabel, label, clearTimer, setStatusBoth]);

  useEffect(() => {
    if (!autoCopy || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void handleCopy();
    onAutoCopyStart?.();
  }, [autoCopy, handleCopy, onAutoCopyStart]);

  let text = label;
  if (status === 'copying') text = '复制中…';
  else if (status === 'copied') text = '✓ 已复制';
  else if (status === 'failed') text = '复制失败，重试';

  let accessibleName = ariaLabel;
  if (ariaLabel) {
    if (status === 'copied') accessibleName = `${ariaLabel}，已复制`;
    else if (status === 'failed') accessibleName = `${ariaLabel}，复制失败，请重试`;
  }

  const classes = [
    'copy-button',
    className ?? '',
    status === 'copied' ? 'is-copied' : '',
    status === 'failed' ? 'is-failed' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type="button"
      className={classes}
      onClick={() => void handleCopy()}
      disabled={disabled || status === 'copying'}
      aria-label={accessibleName}
      title={title}
    >
      {status === 'idle' ? <CopyIcon /> : null}
      <span>{text}</span>
    </button>
  );
}
