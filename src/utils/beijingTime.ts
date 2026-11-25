/**
 * 北京时间工具
 *
 * 为什么不用 new Date().getHours()：后端容器（node:20-alpine）没有设置 TZ，
 * 默认按 UTC 运行；用本地 getter 会把北京时间整体偏移 8 小时，
 * 导致「上午/下午」和 11:30 边界判断全部错位。
 * 这里统一「UTC 毫秒 + 8 小时」后用 UTC getter 读取墙钟，不依赖服务器时区。
 */

/** 北京时间相对 UTC 的固定偏移（中国不使用夏令时） */
export const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface BeijingParts {
  /** 北京日期 YYYY-MM-DD */
  dateKey: string;
  /** 北京当日已过分钟数 0-1439 */
  minutes: number;
  /** 秒 0-59 */
  seconds: number;
  /** 星期 0=周日 */
  weekday: number;
}

/** 读取某一时刻的北京墙钟分量 */
export function getBeijingParts(nowMs: number = Date.now()): BeijingParts {
  const d = new Date(nowMs + BEIJING_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    dateKey: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
    seconds: d.getUTCSeconds(),
    weekday: d.getUTCDay(),
  };
}

/** 复习时段：上午 / 下午 / 不在时段内 */
export type ReviewSession = 'AM' | 'PM' | null;

/**
 * 上午复习窗口起点：09:00（盘前 30 分钟）
 * 为什么不从 00:00 起算：跨零点只是换了交易日，此时弹「上午时段」会打扰深夜还在复盘/看盘的用户；
 * 且前端 00:00 边界会重查状态，会把已经打开的页面直接盖上遮罩。
 */
export const AM_START_MINUTES = 9 * 60;

/**
 * 按北京时间分钟数判定复习时段
 * 边界口径：09:00:00 起算上午、11:30:00 整点算午休；13:00:00 起算下午、15:00:00 整点算收盘后
 */
export function resolveReviewSession(minutes: number): ReviewSession {
  if (minutes >= AM_START_MINUTES && minutes < 11 * 60 + 30) return 'AM';
  if (minutes >= 13 * 60 && minutes < 15 * 60) return 'PM';
  return null;
}

/** 格式化为北京时间 YYYY-MM-DD HH:mm:ss（用于写 read_at 与日志排查） */
export function formatBeijingDateTime(nowMs: number = Date.now()): string {
  const d = new Date(nowMs + BEIJING_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
