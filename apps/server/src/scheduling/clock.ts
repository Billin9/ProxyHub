/** 调度器可注入时钟；测试使用 ManualClock 精确推进虚拟时间。 */
export interface SchedulerClock {
  /** 当前时间（Unix 毫秒）。 */
  now(): number;
  setTimeout(fn: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export class RealClock implements SchedulerClock {
  now(): number {
    return Date.now();
  }

  setTimeout(fn: () => void, delayMs: number): unknown {
    const handle = setTimeout(fn, Math.max(0, delayMs));
    handle.unref?.();
    return handle;
  }

  clearTimeout(handle: unknown): void {
    if (handle !== undefined && handle !== null) {
      clearTimeout(handle as NodeJS.Timeout);
    }
  }
}

interface ManualTimer {
  id: number;
  due: number;
  fn: () => void;
}

async function flushAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * 虚拟时钟：时间只在 advanceBy/advanceTo 时前进，并按到期顺序同步触发定时器，
 * 每次定时器回调后让出事件循环以让 Promise 链完成状态切换。
 */
export class ManualClock implements SchedulerClock {
  private timeMs: number;
  private nextTimerId = 1;
  private readonly timers = new Map<number, ManualTimer>();

  constructor(start: number | string | Date = 0) {
    this.timeMs = normalizeTime(start);
  }

  now(): number {
    return this.timeMs;
  }

  nowIso(): string {
    return new Date(this.timeMs).toISOString();
  }

  setTimeout(fn: () => void, delayMs: number): number {
    if (!Number.isFinite(delayMs)) throw new RangeError('定时器延迟必须为有限数值');
    const id = this.nextTimerId;
    this.nextTimerId += 1;
    this.timers.set(id, { id, due: this.timeMs + Math.max(0, delayMs), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.timers.delete(handle);
  }

  pendingTimerCount(): number {
    return this.timers.size;
  }

  nextTimerAt(): number | null {
    let earliest: number | null = null;
    for (const timer of this.timers.values()) {
      if (earliest === null || timer.due < earliest) earliest = timer.due;
    }
    return earliest;
  }

  async advanceBy(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('前进时间必须为非负有限数值');
    await this.advanceTo(this.timeMs + ms);
  }

  async advanceTo(target: number | string | Date): Promise<void> {
    const targetMs = normalizeTime(target);
    if (targetMs < this.timeMs) throw new RangeError('虚拟时钟不能倒退');
    await flushAsyncWork();
    for (;;) {
      const next = this.takeNextDue(targetMs);
      if (next === null) break;
      this.timeMs = Math.max(this.timeMs, next.due);
      next.fn();
      await flushAsyncWork();
    }
    this.timeMs = targetMs;
    await flushAsyncWork();
  }

  private takeNextDue(targetMs: number): ManualTimer | null {
    let selected: ManualTimer | null = null;
    for (const timer of this.timers.values()) {
      if (timer.due > targetMs) continue;
      if (
        selected === null ||
        timer.due < selected.due ||
        (timer.due === selected.due && timer.id < selected.id)
      ) {
        selected = timer;
      }
    }
    if (selected !== null) this.timers.delete(selected.id);
    return selected;
  }
}

function normalizeTime(value: number | string | Date): number {
  const ms = typeof value === 'number' ? value : value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new RangeError('时间必须为有效的毫秒数、日期或 ISO 8601 时间');
  }
  return ms;
}
