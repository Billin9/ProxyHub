import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  REGION_LIMIT_PRESETS,
  parseRegionLimitInput,
  type RegionLimit,
} from '@proxyhub/contracts';
import { ChevronDownIcon } from './Icons.tsx';
import { Menu } from './Menu.tsx';

export interface LimitMenuProps {
  value: RegionLimit;
  onChange: (value: RegionLimit) => void;
  /** 触发按钮上的可见文字，例如「每个地区最多 5 个」或「5 个」。 */
  buttonLabel: string;
  /** 触发按钮的可读名称，未提供时使用完整描述「每个地区最多 N 个」。 */
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
}

/**
 * 首页与配置表单共用的每地区上限选择器。
 * 预设 1/3/5/10 或自定义正整数；无效输入、取消和 Esc 均保留原值。
 * 菜单作为独立一层参与 Esc 栈，关闭后焦点返回触发按钮。
 */
export function LimitMenu({
  value,
  onChange,
  buttonLabel,
  ariaLabel,
  className,
  disabled = false,
}: LimitMenuProps) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'presets' | 'custom'>('presets');
  const [customText, setCustomText] = useState('');
  const [error, setError] = useState('');
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const menuId = `${baseId}-menu`;
  const inputId = `${baseId}-custom`;
  const errorId = `${baseId}-error`;

  useEffect(() => {
    if (open && view === 'custom') {
      const input = inputRef.current;
      if (input) {
        input.focus({ preventScroll: true });
        input.select();
      }
    }
  }, [open, view]);

  const openMenu = () => {
    setView('presets');
    setError('');
    setCustomText(String(value));
    setOpen((current) => !current);
  };

  const apply = (next: RegionLimit) => {
    setOpen(false);
    onChange(next);
  };

  const openCustom = () => {
    setCustomText(String(value));
    setError('');
    setView('custom');
  };

  const applyCustom = () => {
    const parsed = parseRegionLimitInput(customText);
    if (parsed === null) {
      setError('请填写有效的正整数');
      inputRef.current?.focus();
      return;
    }
    apply(parsed);
  };

  const handleCustomKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applyCustom();
  };

  const close = () => setOpen(false);
  const label = ariaLabel ?? `每个地区最多 ${value} 个`;

  return (
    <span className="limit-menu-root">
      <button
        ref={buttonRef}
        type="button"
        className={className ? `limit ${className}` : 'limit'}
        onClick={openMenu}
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={label}
        title={label}
        disabled={disabled}
      >
        <span>{buttonLabel}</span>
        <ChevronDownIcon />
      </button>
      {open ? (
        <Menu id={menuId} label="每个地区最多保留的出口数" anchor={buttonRef.current} onClose={close}>
          <div id={`${menuId}-presets`} hidden={view !== 'presets'}>
            {REGION_LIMIT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                value={preset}
                className="menu-option"
                aria-pressed={preset === value}
                onClick={() => apply(preset)}
              >
                每个地区 {preset} 个
              </button>
            ))}
            <button type="button" className="menu-option custom-open" onClick={openCustom}>
              自定义数量…
            </button>
          </div>
          <div className="custom-limit-form" hidden={view !== 'custom'}>
            <label htmlFor={inputId}>每个地区最多保留</label>
            <input
              ref={inputRef}
              id={inputId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={customText}
              onChange={(event) => {
                setCustomText(event.target.value);
                if (error) setError('');
              }}
              onKeyDown={handleCustomKeyDown}
              aria-describedby={error ? errorId : undefined}
              aria-invalid={error ? true : undefined}
            />
            {error ? (
              <small id={errorId} className="field-error" role="alert">
                {error}
              </small>
            ) : null}
            <div className="menu-actions">
              <button type="button" className="plain" onClick={close}>
                取消
              </button>
              <button type="button" className="strong" onClick={applyCustom}>
                应用
              </button>
            </div>
          </div>
        </Menu>
      ) : null}
    </span>
  );
}
