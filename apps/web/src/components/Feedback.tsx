import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export type FeedbackKind = 'success' | 'info' | 'warning' | 'error';

interface ToastItem {
  id: number;
  kind: FeedbackKind;
  message: string;
}

export interface FeedbackApi {
  notify: (kind: FeedbackKind, message: string, durationMs?: number) => number;
  dismiss: (id: number) => void;
}

const FeedbackContext = createContext<FeedbackApi | null>(null);

const TIMEOUTS: Record<FeedbackKind, number> = {
  success: 4000,
  info: 4000,
  warning: 6000,
  error: 8000,
};

export function useFeedback(): FeedbackApi {
  const context = useContext(FeedbackContext);
  if (!context) throw new Error('useFeedback 必须在 FeedbackProvider 内使用');
  return context;
}

/**
 * 统一状态反馈：所有复制、保存、退出、改密等结果通过同一组可读的 status / alert 提示播报。
 * 成功与一般信息为 role="status"，错误与警告为 role="alert"。
 */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const notify = useCallback(
    (kind: FeedbackKind, message: string, durationMs = TIMEOUTS[kind]) => {
      const id = nextId.current;
      nextId.current += 1;
      setToasts((current) => [...current.slice(-2), { id, kind, message }]);
      const timer = setTimeout(() => {
        timers.current.delete(id);
        setToasts((current) => current.filter((toast) => toast.id !== id));
      }, durationMs);
      timers.current.set(id, timer);
      return id;
    },
    [],
  );

  useEffect(() => {
    const activeTimers = timers.current;
    return () => {
      for (const timer of activeTimers.values()) clearTimeout(timer);
      activeTimers.clear();
    };
  }, []);

  const api = useMemo(() => ({ notify, dismiss }), [notify, dismiss]);

  return (
    <FeedbackContext.Provider value={api}>
      {children}
      <div className="toast-region" aria-label="操作反馈">
        {toasts.map((toast) => {
          const role = toast.kind === 'error' || toast.kind === 'warning' ? 'alert' : 'status';
          return (
            <div key={toast.id} className={`toast toast-${toast.kind}`} role={role}>
              <span className="toast-message">{toast.message}</span>
              <button
                type="button"
                className="toast-close"
                aria-label="关闭提示"
                onClick={() => dismiss(toast.id)}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
    </FeedbackContext.Provider>
  );
}
