import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { resetLayersForTest } from '../src/components/LayerStack.ts';
import { resetClipboard } from './helpers.tsx';

// jsdom 不含 matchMedia；默认按桌面处理，手机放置场景由具体测试覆盖。
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

afterEach(() => {
  cleanup();
  resetLayersForTest();
  resetClipboard();
  document.body.className = '';
  vi.useRealTimers();
});
