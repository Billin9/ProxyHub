/** 复制失败时抛出，调用方保留原地址并提供重试。 */
export class ClipboardError extends Error {
  constructor(message = '无法写入剪贴板') {
    super(message);
    this.name = 'ClipboardError';
  }
}

function fallbackCopy(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

/**
 * 把文本写入剪贴板；优先使用 Clipboard API，不可用或被拒绝时回退到 execCommand。
 * 失败时抛出 ClipboardError，由界面显示「复制失败，重试」且不更换原地址。
 */
export async function copyText(text: string): Promise<void> {
  if (!text) throw new ClipboardError('没有可复制的内容');

  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return;
    } catch {
      // 继续尝试回退方案
    }
  }

  if (fallbackCopy(text)) return;
  throw new ClipboardError('无法写入剪贴板');
}
