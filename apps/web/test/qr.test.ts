import { describe, expect, it } from 'vitest';
import { encodeQr } from '../src/regions/home/qr.ts';

describe('本地二维码编码', () => {
  it('生成三处定位图案与确定性矩阵', () => {
    const qr = encodeQr('HELLO WORLD');
    expect(qr.version).toBe(1);
    expect(qr.size).toBe(21);
    for (const [left, top] of [
      [0, 0],
      [14, 0],
      [0, 14],
    ] as const) {
      expect(qr.modules[top]?.[left]).toBe(true);
      expect(qr.modules[top + 3]?.[left + 3]).toBe(true);
      expect(qr.modules[top + 1]?.[left + 1]).toBe(false);
    }
    expect(encodeQr('HELLO WORLD').modules).toEqual(qr.modules);
  });

  it('按内容长度切换版本，超出版本 15 容量或空内容时抛出错误', () => {
    const qr = encodeQr('A'.repeat(250));
    expect(qr.version).toBeGreaterThanOrEqual(10);
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(() => encodeQr('A'.repeat(600))).toThrow(/过长/);
    expect(() => encodeQr('')).toThrow();
  });
});
