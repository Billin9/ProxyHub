/** 每日全量检测计划；默认按 UTC+8 计算（固定偏移，无夏令时）。 */
export interface DailyScheduleConfig {
  hour: number;
  minute: number;
  /** 相对 UTC 的分钟偏移；UTC+8 为 480。 */
  utcOffsetMinutes: number;
}

export const DAILY_SCHEDULE_UTC8: Readonly<DailyScheduleConfig> = Object.freeze({
  hour: 3,
  minute: 0,
  utcOffsetMinutes: 480,
});

/**
 * 默认时限：
 * - 整轮截止 30 分钟：2,000 候选在默认并发下的受控整轮约数分钟，保留数倍余量；
 * - 单项有效时间 60 秒，覆盖页面 30 秒、出口 2 × 8 秒、延迟 5 秒、GeoIP 3 秒及清理余量。
 * 最坏情况（2,000 项全部超时）超过 30 分钟时按整轮中断安全回退，不部分发布。
 */
export const DEFAULT_ROUND_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_ITEM_TIMEOUT_MS = 60 * 1000;
export const ITEM_CLEANUP_MARGIN_MS = 6_000;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export function normalizeDailySchedule(
  input: Partial<DailyScheduleConfig> | undefined,
): DailyScheduleConfig {
  const schedule: DailyScheduleConfig = {
    hour: input?.hour ?? DAILY_SCHEDULE_UTC8.hour,
    minute: input?.minute ?? DAILY_SCHEDULE_UTC8.minute,
    utcOffsetMinutes: input?.utcOffsetMinutes ?? DAILY_SCHEDULE_UTC8.utcOffsetMinutes,
  };
  if (!Number.isInteger(schedule.hour) || schedule.hour < 0 || schedule.hour > 23) {
    throw new RangeError('每日定时小时必须为 0–23 的整数');
  }
  if (!Number.isInteger(schedule.minute) || schedule.minute < 0 || schedule.minute > 59) {
    throw new RangeError('每日定时分钟必须为 0–59 的整数');
  }
  if (
    !Number.isInteger(schedule.utcOffsetMinutes) ||
    schedule.utcOffsetMinutes < -14 * 60 ||
    schedule.utcOffsetMinutes > 14 * 60
  ) {
    throw new RangeError('每日定时时区偏移必须为 -840–840 的整数分钟');
  }
  return schedule;
}

/**
 * 下一个严格晚于 nowMs 的每日定时时间（UTC 毫秒）。
 * 恰好位于计划时刻时视为刚触发过，返回次日同一时刻。
 */
export function nextDailyRunAt(
  nowMs: number,
  schedule: DailyScheduleConfig = DAILY_SCHEDULE_UTC8,
): number {
  if (!Number.isFinite(nowMs)) throw new RangeError('当前时间必须为有限数值');
  const offsetMs = schedule.utcOffsetMinutes * MINUTE_MS;
  const localNow = nowMs + offsetMs;
  const localMidnight = Math.floor(localNow / DAY_MS) * DAY_MS;
  const scheduledLocal =
    localMidnight + schedule.hour * HOUR_MS + schedule.minute * MINUTE_MS;
  const nextLocal = scheduledLocal > localNow ? scheduledLocal : scheduledLocal + DAY_MS;
  return nextLocal - offsetMs;
}
