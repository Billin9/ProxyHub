import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { getFocusableElements, pushLayer, removeLayer } from './LayerStack.ts';

export interface DialogProps {
  labelledBy: string;
  describedBy?: string;
  onClose: () => void;
  className?: string;
  children: ReactNode;
}

/**
 * 可访问模态弹窗：portal 到 body、背景 inert、焦点陷阱、Esc 关闭并返回触发元素。
 * 关闭后焦点返回打开时聚焦的元素（若仍在文档中）。
 */
export function Dialog({ labelledBy, describedBy, onClose, className, children }: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return undefined;
    const id = Symbol('dialog');
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    pushLayer({
      id,
      modal: true,
      onEscape: () => onCloseRef.current(),
      getContainer: () => panelRef.current,
    });

    const explicit = panel.querySelector<HTMLElement>('[data-autofocus]');
    const focusables = getFocusableElements(panel);
    const initial = explicit ?? focusables[0] ?? panel;
    initial.focus({ preventScroll: true });

    return () => {
      removeLayer(id);
      if (!previouslyFocused) return;
      const restore = () => {
        if (!previouslyFocused.isConnected) return;
        if (document.activeElement === previouslyFocused) return;
        const active = document.activeElement;
        // 仅在焦点仍停留在页面根节点时恢复，避免抢占用户随后主动聚焦的元素
        if (active && active !== document.body && active !== document.documentElement) return;
        previouslyFocused.focus({ preventScroll: true });
      };
      // 背景容器的 inert 在下一帧提交后才移除；立即尝试并在随后补试
      restore();
      if (document.activeElement !== previouslyFocused) {
        queueMicrotask(restore);
        setTimeout(restore, 0);
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
      }
    };
  }, []);

  const handleBackdropMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  return createPortal(
    <div className="dialog-backdrop" onMouseDown={handleBackdropMouseDown}>
      <div
        ref={panelRef}
        className={className ? `dialog-panel ${className}` : 'dialog-panel'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
