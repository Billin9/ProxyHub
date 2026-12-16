const DAY_MS = 24 * 60 * 60 * 1000;
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;

function utc8DayIndex(timestamp: number): number {
  return Math.floor((timestamp + UTC8_OFFSET_MS) / DAY_MS);
}

function utc8Clock(timestamp: number): string {
  const shifted = new Date(timestamp + UTC8_OFFSET_MS);
  const hours = String(shifted.getUTCHours()).padStart(2, '0');
  const minutes = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

/**
 * 把 ISO 时间格式化为 UTC+8 的「今天 / 昨天 / 前天 HH:mm」或「N 月 N 日 HH:mm」。
 * 仅用于订阅源行等局部时间展示；页头不展示更新计划和成功时间。
 */
export function formatUtc8Time(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return '暂无同步记录';
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return '暂无同步记录';
  const nowMs = now.getTime();
  const dayDiff = utc8DayIndex(nowMs) - utc8DayIndex(timestamp);
  const clock = utc8Clock(timestamp);
  if (dayDiff === 0) return `今天 ${clock}`;
  if (dayDiff === 1) return `昨天 ${clock}`;
  if (dayDiff === 2) return `前天 ${clock}`;
  const shifted = new Date(timestamp + UTC8_OFFSET_MS);
  if (shifted.getUTCFullYear() === new Date(nowMs + UTC8_OFFSET_MS).getUTCFullYear()) {
    return `${shifted.getUTCMonth() + 1} 月 ${shifted.getUTCDate()} 日 ${clock}`;
  }
  return `${shifted.getUTCFullYear()} 年 ${shifted.getUTCMonth() + 1} 月 ${shifted.getUTCDate()} 日 ${clock}`;
}

export function formatLastSuccess(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return '暂无同步记录';
  return `上次成功 ${formatUtc8Time(iso, now)}`;
}
