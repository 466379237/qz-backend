import { isTradingDay, nextTradingDay } from './tradingDays.js';
import { DOT_MONITOR_DURATIONS } from '../constants/doTParams.js';
import type { DoTMonitorDuration } from '../constants/doTParams.js';

/**
 * 做T 监听名单「监听时段」计算（纯函数，可被接口、测试、迁移校验共用）
 *
 * 统一口径（方案 v1.5，一切按交易日 + 到期收敛到收盘）：
 *   - DAY   1天：交易日且 now < 收盘 → 当日收盘；否则 → 下一交易日收盘
 *   - WEEK  1周：起始日（非交易日顺延）记为第 1 个交易日，数 N（默认 5）个交易日，取末日收盘
 *   - MONTH 1个月：起始日 +1 自然月同日（无同日取月末），非交易日顺延，取该日收盘
 *
 * 为什么不做成 24h/7天/30天：监听只在交易时段产生价值，自然日会把隔夜与周末算进时长，
 * 用户看到的「剩余时间」与实际盯盘机会不符；且到期落在盘中某一刻会突然断掉盯盘。
 *
 * 时区：全部使用服务器本地时间（Asia/Shanghai，无夏令时），
 * 到期判定禁止在 SQL 里用 NOW()，避免 DB 与应用时区不一致导致提前/延后过期。
 */

export interface MonitorWindowOptions {
  /** 到期收敛时刻 HH:mm（默认 do_t_watch_close_time=15:00） */
  closeTime: string;
  /** 「1周」按交易日计数的天数（默认 5） */
  weekTradingDays: number;
}

export interface MonitorWindow {
  startAt: Date;
  endAt: Date;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 本地日期键 YYYY-MM-DD（不要用 toISOString，会被 UTC 偏移带偏） */
export function formatDateKeyLocal(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 解析 HH:mm；非法值回退 15:00（配置层已做格式校验，这里只兜底） */
function parseCloseTime(closeTime: string): { hour: number; minute: number } {
  const match = /^(\d{2}):(\d{2})$/.exec(closeTime ?? '');
  const hour = Number(match?.[1] ?? 15);
  const minute = Number(match?.[2] ?? 0);
  if (hour > 23 || minute > 59) return { hour: 15, minute: 0 };
  return { hour, minute };
}

/** 指定日期键的收盘时刻（本地时间） */
function atClose(dateKey: string, closeTime: string): Date {
  const { hour, minute } = parseCloseTime(closeTime);
  return new Date(`${dateKey}T${pad2(hour)}:${pad2(minute)}:00`);
}

/**
 * 加 N 个自然月并保持「同日」；目标月没有该日时取月末（如 1-31 → 2-28），
 * 避免「2-31 不存在 → 顺延到 3-3」导致实际变成 1 个月 + 2 天。
 */
export function addMonthsKeepingDay(dateKey: string, months: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const target = new Date(y, m - 1 + months, 1, 12, 0, 0);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  const day = Math.min(d, lastDay);
  return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(day)}`;
}

/** 校验档位取值（添加/续期接口入参） */
export function isMonitorDuration(value: unknown): value is DoTMonitorDuration {
  return DOT_MONITOR_DURATIONS.includes(value as DoTMonitorDuration);
}

/**
 * 计算监听窗口。
 * @param duration 档位 DAY / WEEK / MONTH
 * @param now 添加或续期时刻（start 原样使用，便于展示「什么时候加的」）
 */
export function computeMonitorWindow(
  duration: DoTMonitorDuration,
  now: Date,
  options: MonitorWindowOptions,
): MonitorWindow {
  const todayKey = formatDateKeyLocal(now);
  const close = parseCloseTime(options.closeTime);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const closeMinutes = close.hour * 60 + close.minute;

  let endKey: string;

  if (duration === 'DAY') {
    // 交易日且在收盘前 → 当日收盘；已过收盘或非交易日 → 下一交易日收盘
    const inSession = isTradingDay(todayKey) && nowMinutes < closeMinutes;
    endKey = inSession ? todayKey : nextTradingDay(todayKey);
  } else if (duration === 'WEEK') {
    // 起始日（非交易日顺延）记为第 1 个交易日，向后数 N-1 个
    let cursor = isTradingDay(todayKey) ? todayKey : nextTradingDay(todayKey);
    const count = Math.max(1, Number(options.weekTradingDays) || 5);
    for (let i = 1; i < count; i++) {
      cursor = nextTradingDay(cursor);
    }
    endKey = cursor;
  } else {
    // 自然月同日；非交易日顺延到下一交易日
    let cursor = addMonthsKeepingDay(todayKey, 1);
    if (!isTradingDay(cursor)) cursor = nextTradingDay(cursor);
    endKey = cursor;
  }

  return { startAt: now, endAt: atClose(endKey, options.closeTime) };
}

/**
 * 剩余时间文案（前端直接展示，避免两端各写一套格式化）
 * - 已到期：已过期
 * - ≥1 天：N 天 [H 小时]
 * - ≥1 小时：H 小时 M 分钟
 * - 其它：M 分钟（不足 1 分钟按 1 分钟）
 */
export function formatRemainingText(endAt: Date, now: Date): string {
  const diffMs = endAt.getTime() - now.getTime();
  if (diffMs <= 0) return '已过期';
  const totalMinutes = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  return `${Math.max(minutes, 1)} 分钟`;
}
