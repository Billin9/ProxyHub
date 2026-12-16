import { useSyncExternalStore } from 'react';

export interface LayerEntry {
  id: symbol;
  /** 模态层会启用焦点陷阱与背景 inert；非模态层（下拉菜单）只参与 Esc 层级。 */
  modal: boolean;
  onEscape: () => void;
  getContainer: () => HTMLElement | null;
}

const layers: LayerEntry[] = [];
const subscribers = new Set<() => void>();
let listenersAttached = false;

function emit(): void {
  for (const subscriber of subscribers) subscriber();
}

function isVisible(element: HTMLElement): boolean {
  if (element.closest('[hidden]')) return false;
  if (element.getAttribute('aria-hidden') === 'true') return false;
  if ((element as HTMLButtonElement).disabled) return false;
  return element.tabIndex !== -1;
}

/** 返回容器内可聚焦元素；顺序与 DOM 一致，供焦点陷阱与初始聚焦使用。 */
export function getFocusableElements(root: ParentNode | null): HTMLElement[] {
  if (!root) return [];
  const nodes = root.querySelectorAll<HTMLElement>(
    [
      'a[href]',
      'button:not([disabled])',
      'input:not([disabled]):not([type="hidden"])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[tabindex]:not([tabindex="-1"])',
    ].join(','),
  );
  return Array.from(nodes).filter(isVisible);
}

function topLayer(): LayerEntry | undefined {
  return layers[layers.length - 1];
}

function topModalLayer(): LayerEntry | undefined {
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index];
    if (layer?.modal) return layer;
  }
  return undefined;
}

function handleKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return;

  if (event.key === 'Escape' || event.key === 'Esc') {
    const top = topLayer();
    if (!top) return;
    event.preventDefault();
    event.stopPropagation();
    top.onEscape();
    return;
  }

  if (event.key !== 'Tab') return;
  const modal = topModalLayer();
  if (!modal) return;
  const container = modal.getContainer();
  if (!container) return;

  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus({ preventScroll: true });
    return;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!first || !last) return;

  if (!container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus({ preventScroll: true });
    return;
  }
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus({ preventScroll: true });
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
}

function handleFocusIn(event: FocusEvent): void {
  const modal = topModalLayer();
  if (!modal) return;
  const container = modal.getContainer();
  if (!container) return;
  const target = event.target;
  if (target instanceof Node && container.contains(target)) return;
  const focusables = getFocusableElements(container);
  (focusables[0] ?? container).focus({ preventScroll: true });
}

function syncDocumentState(): void {
  if (typeof document === 'undefined') return;
  const hasLayer = layers.length > 0;
  if (hasLayer && !listenersAttached) {
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('focusin', handleFocusIn);
    listenersAttached = true;
  } else if (!hasLayer && listenersAttached) {
    document.removeEventListener('keydown', handleKeyDown);
    document.removeEventListener('focusin', handleFocusIn);
    listenersAttached = false;
  }
  const hasModal = layers.some((layer) => layer.modal);
  document.body.classList.toggle('has-modal', hasModal);
}

/** 打开一层（弹窗或菜单）时压栈；关闭时用返回的函数出栈。 */
export function pushLayer(entry: LayerEntry): void {
  layers.push(entry);
  syncDocumentState();
  emit();
}

export function removeLayer(id: symbol): void {
  const index = layers.findIndex((layer) => layer.id === id);
  if (index >= 0) layers.splice(index, 1);
  syncDocumentState();
  emit();
}

export function subscribeLayerCount(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function getModalLayerCount(): number {
  return layers.filter((layer) => layer.modal).length;
}

/** 当前模态层数量；用于给背景容器设置 inert / aria-hidden。 */
export function useModalLayerCount(): number {
  return useSyncExternalStore(subscribeLayerCount, getModalLayerCount, () => 0);
}

/** 测试辅助：清空残留层（如测试提前卸载了组件）。 */
export function resetLayersForTest(): void {
  layers.length = 0;
  syncDocumentState();
  emit();
}
