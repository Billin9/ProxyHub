import { useState, type RefObject } from 'react';
import { EyeIcon } from './Icons.tsx';

export interface PasswordFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  autoComplete?: string;
  describedBy?: string;
  invalid?: boolean;
  disabled?: boolean;
  placeholder?: string;
  dataAutofocus?: boolean;
}

/** 带显隐切换的密码输入框；按钮有 aria-pressed 与可读标签，不提交表单。 */
export function PasswordField({
  id,
  label,
  value,
  onChange,
  inputRef,
  autoComplete = 'current-password',
  describedBy,
  invalid = false,
  disabled = false,
  placeholder,
  dataAutofocus = false,
}: PasswordFieldProps) {
  const [visible, setVisible] = useState(false);

  return (
    <div className="password-field-group">
      <label htmlFor={id}>{label}</label>
      <div className="password-field">
        <input
          ref={inputRef}
          id={id}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          autoComplete={autoComplete}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          disabled={disabled}
          placeholder={placeholder}
          data-autofocus={dataAutofocus ? '' : undefined}
          spellCheck={false}
          autoCapitalize="off"
        />
        <button
          type="button"
          className="plain password-toggle"
          aria-label={visible ? '隐藏密码' : '显示密码'}
          aria-pressed={visible}
          aria-controls={id}
          title={visible ? '隐藏密码' : '显示密码'}
          onClick={() => setVisible((current) => !current)}
          disabled={disabled}
        >
          <EyeIcon visible={visible} />
        </button>
      </div>
    </div>
  );
}
