import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { pushLayer, removeLayer } from './LayerStack.ts';

export interface MenuProps {
  id: string;
  label: string;
  anchor: HTMLElement | null;
  onClose: () => void;
  className?: string;
  children: ReactNode;
}

const MIN_MENU_HEIGHT = 140;

/**
 * 下拉菜单层：贴近触发按钮定位，打开时聚焦选中项或首个按钮，
 * 方向键在按钮间移动；Esc / 点击外部关闭并把焦点还给触发按钮。
 * 与弹窗组合时作为独立一层，Esc 先关菜单再关弹窗。
 */
export function Menu({ id, label, anchor, onClose, className, children }: MenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', visibility: 'hidden' });

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return undefined;

    const place = () => {
      const trigger = anchorRef.current;
      const element = menuRef.current;
      if (!trigger || !element) return;
      const box = trigger.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 1024;
      const viewportHeight = window.innerHeight || 768;
      const menuWidth = element.offsetWidth || 174;
      const menuHeight = element.offsetHeight || 0;
      const below = viewportHeight - box.bottom - 12;
      const above = box.top - 12;
      const maxHeight = Math.max(MIN_MENU_HEIGHT, Math.max(above, below));
      const placeBelow = menuHeight <= below || below >= above;
      const top = placeBelow ? box.bottom + 6 : box.top - menuHeight - 6;
      const left = Math.max(6, Math.min(box.right || 6, viewportWidth - 6) - menuWidth);
      setStyle({
        position: 'fixed',
        top: Math.max(6, top),
        left,
        maxHeight,
        visibility: 'visible',
      });
    };

    place();
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => place());
    resizeObserver?.observe(menu);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, []);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return undefined;
    const idSym = Symbol('menu');

    pushLayer({
      id: idSym,
      modal: false,
      onEscape: () => onCloseRef.current(),
      getContainer: () => menuRef.current,
    });

    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menu.contains(target)) return;
      const trigger = anchorRef.current;
      if (trigger && trigger.contains(target)) return;
      onCloseRef.current();
    };
    document.addEventListener('mousedown', handleOutside);

    return () => {
      document.removeEventListener('mousedown', handleOutside);
      removeLayer(idSym);
      const trigger = anchorRef.current;
      if (trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  // 菜单首次定位后才会从 visibility:hidden 切为可见；在可见后再聚焦选中项或首项。
  useEffect(() => {
    if (style.visibility !== 'visible') return;
    const menu = menuRef.current;
    if (!menu) return;
    const selected = menu.querySelector<HTMLElement>('[aria-pressed="true"]');
    const buttons = getAllButtons(menu);
    (selected ?? buttons[0] ?? menu).focus({ preventScroll: true });
  }, [style.visibility]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
      return;
    }
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
      return;
    }
    const menu = menuRef.current;
    if (!menu) return;
    const buttons = getAllButtons(menu);
    if (buttons.length === 0) return;
    const active = document.activeElement;
    const currentIndex = active instanceof HTMLButtonElement ? buttons.indexOf(active) : -1;
    let nextIndex = currentIndex;
    if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1 + buttons.length) % buttons.length;
    else if (event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') nextIndex = 0;
    else nextIndex = buttons.length - 1;
    event.preventDefault();
    buttons[nextIndex]?.focus({ preventScroll: true });
  };

  const classes = className ? `menu-panel ${className}` : 'menu-panel';
  return (
    <div
      ref={menuRef}
      id={id}
      className={classes}
      role="group"
      aria-label={label}
      tabIndex={-1}
      style={style}
      onKeyDown={handleKeyDown}
    >
      {children}
    </div>
  );
}

function getAllButtons(menu: HTMLElement): HTMLButtonElement[] {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not([disabled])')).filter(
    (button) => !button.closest('[hidden]'),
  );
}
