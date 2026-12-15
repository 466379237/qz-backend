/**
 * 北京时间工具（兼容现有调用方）
 *
 * 实现统一收口到 config/timezone.ts：进程默认时区与 ORM 编解码使用同一套 +08 规则。
 */
import { getBeijingWallClock } from '../config/timezone.js';

export { BEIJING_OFFSET_MS, formatBeijingDateTime } from '../config/timezone.js';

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
  return getBeijingWallClock(nowMs);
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
