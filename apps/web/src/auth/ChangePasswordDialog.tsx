import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { errorMessage, isApiRequestError } from '../api/errors.ts';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  type AuthApi,
} from '../api/types.ts';
import { Dialog } from '../components/Dialog.tsx';
import { PasswordField } from '../components/PasswordField.tsx';

interface ChangePasswordDialogProps {
  api: AuthApi;
  onClose: () => void;
  onChanged: () => void;
}

interface FieldErrors {
  current?: string;
  next?: string;
  confirm?: string;
  form?: string;
}

/**
 * 修改管理密码：需验证当前密码并输入两次新密码。
 * 成功后由调用方结束当前会话并回到登录页（所有旧会话失效，需用新密码重新登录）。
 */
export function ChangePasswordDialog({ api, onClose, onChanged }: ChangePasswordDialogProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [pending, setPending] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ field: 'current' | 'next' | 'confirm'; token: number } | null>(null);
  const focusTokenRef = useRef(0);
  const currentRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const hintId = `${baseId}-hint`;
  const currentErrorId = `${baseId}-current-error`;
  const nextErrorId = `${baseId}-next-error`;
  const confirmErrorId = `${baseId}-confirm-error`;
  const formErrorId = `${baseId}-form-error`;

  const requestFocus = (field: 'current' | 'next' | 'confirm') => {
    focusTokenRef.current += 1;
    setFocusRequest({ field, token: focusTokenRef.current });
  };

  const focusFirstInvalid = (nextErrors: FieldErrors) => {
    if (nextErrors.current) requestFocus('current');
    else if (nextErrors.next) requestFocus('next');
    else if (nextErrors.confirm) requestFocus('confirm');
  };

  useEffect(() => {
    if (!focusRequest || pending) return;
    if (focusRequest.field === 'current') currentRef.current?.focus();
    else if (focusRequest.field === 'next') nextRef.current?.focus();
    else confirmRef.current?.focus();
  }, [focusRequest, pending]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;

    const nextErrors: FieldErrors = {};
    if (currentPassword.length === 0) {
      nextErrors.current = '请输入当前密码';
    }
    if (newPassword.length < PASSWORD_MIN_LENGTH) {
      nextErrors.next = `新密码至少需要 ${PASSWORD_MIN_LENGTH} 个字符`;
    } else if (newPassword.length > PASSWORD_MAX_LENGTH) {
      nextErrors.next = `新密码不能超过 ${PASSWORD_MAX_LENGTH} 个字符`;
    } else if (newPassword === currentPassword) {
      nextErrors.next = '新密码不能与当前密码相同';
    }
    if (confirmPassword !== newPassword) {
      nextErrors.confirm = '两次输入的新密码不一致';
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      focusFirstInvalid(nextErrors);
      return;
    }

    setPending(true);
    setErrors({});
    try {
      await api.changePassword({ currentPassword, newPassword });
      onChanged();
    } catch (caught) {
      if (isApiRequestError(caught) && caught.code === 'UNAUTHORIZED') {
        const next: FieldErrors = { current: '当前密码不正确' };
        setErrors(next);
        requestFocus('current');
      } else if (isApiRequestError(caught) && caught.code === 'RATE_LIMITED') {
        setErrors({ form: caught.message || '尝试过于频繁，请稍后重试。' });
      } else if (isApiRequestError(caught) && caught.code === 'INVALID_REQUEST') {
        setErrors({ form: caught.message || '新密码不符合要求。' });
      } else {
        setErrors({ form: errorMessage(caught, '修改密码失败，请检查网络后重试。') });
      }
      setPending(false);
    }
  };

  const currentDescribedBy = errors.current ? currentErrorId : undefined;
  const nextDescribedBy = errors.next ? `${hintId} ${nextErrorId}` : hintId;
  const confirmDescribedBy = errors.confirm ? confirmErrorId : undefined;

  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="dialog-password">
      <div className="dialog-head">
        <h2 id={titleId}>修改管理密码</h2>
        <button type="button" className="plain close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>
      <p className="text dialog-intro">修改后，所有管理会话将失效，需要重新登录。</p>
      <form noValidate autoComplete="off" onSubmit={(event) => void handleSubmit(event)}>
        <div className="password-field-block">
          <PasswordField
            id={`${baseId}-current`}
            label="当前密码"
            value={currentPassword}
            onChange={(value) => {
              setCurrentPassword(value);
              if (errors.current) setErrors((previous) => ({ ...previous, current: undefined }));
            }}
            inputRef={currentRef}
            autoComplete="current-password"
            describedBy={currentDescribedBy}
            invalid={Boolean(errors.current)}
            disabled={pending}
            dataAutofocus
          />
          {errors.current ? (
            <p id={currentErrorId} className="field-error" role="alert">
              {errors.current}
            </p>
          ) : null}
        </div>
        <div className="password-field-block">
          <PasswordField
            id={`${baseId}-new`}
            label="新密码"
            value={newPassword}
            onChange={(value) => {
              setNewPassword(value);
              if (errors.next) setErrors((previous) => ({ ...previous, next: undefined }));
            }}
            inputRef={nextRef}
            autoComplete="new-password"
            describedBy={nextDescribedBy}
            invalid={Boolean(errors.next)}
            disabled={pending}
          />
          <p id={hintId} className="field-hint">
            至少 {PASSWORD_MIN_LENGTH} 个字符，最多 {PASSWORD_MAX_LENGTH} 个字符。
          </p>
          {errors.next ? (
            <p id={nextErrorId} className="field-error" role="alert">
              {errors.next}
            </p>
          ) : null}
        </div>
        <div className="password-field-block">
          <PasswordField
            id={`${baseId}-confirm`}
            label="确认新密码"
            value={confirmPassword}
            onChange={(value) => {
              setConfirmPassword(value);
              if (errors.confirm) setErrors((previous) => ({ ...previous, confirm: undefined }));
            }}
            inputRef={confirmRef}
            autoComplete="new-password"
            describedBy={confirmDescribedBy}
            invalid={Boolean(errors.confirm)}
            disabled={pending}
          />
          {errors.confirm ? (
            <p id={confirmErrorId} className="field-error" role="alert">
              {errors.confirm}
            </p>
          ) : null}
        </div>
        {errors.form ? (
          <p id={formErrorId} className="form-error" role="alert">
            {errors.form}
          </p>
        ) : null}
        <div className="dialog-actions">
          <button type="button" className="plain" onClick={onClose} disabled={pending}>
            取消
          </button>
          <button
            type="submit"
            className="strong"
            disabled={pending}
            aria-describedby={errors.form ? formErrorId : undefined}
            aria-busy={pending || undefined}
          >
            {pending ? '正在保存…' : '保存新密码'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
