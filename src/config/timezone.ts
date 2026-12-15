/**
 * 全项目统一的北京时间入口。
 *
 * 为什么在模块顶层设置 TZ：服务器/容器可能默认 UTC，而大量历史代码仍使用
 * getFullYear/getHours 等本地 getter。固定进程时区可让这些代码与业务日界一致；
 * ORM 的 DATETIME 编解码另用本模块的固定 +08 工具，不依赖宿主机时区。
 */
export const BEIJING_TIME_ZONE = 'Asia/Shanghai';
export const BEIJING_OFFSET_MINUTES = 8 * 60;
export const BEIJING_OFFSET_MS = BEIJING_OFFSET_MINUTES * 60 * 1000;

process.env.TZ = BEIJING_TIME_ZONE;

const pad = (value: number, length = 2): string => String(value).padStart(length, '0');

/** 将时间戳格式化为北京墙钟；默认精确到秒，可传毫秒精度。 */
export function formatBeijingDateTime(value: number | Date = Date.now(), fsp = 0): string {
  const ms = typeof value === 'number' ? value : value.getTime();
  const date = new Date(ms + BEIJING_OFFSET_MS);
  const base = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} `
    + `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  return fsp > 0 ? `${base}.${pad(date.getUTCMilliseconds(), 3).slice(0, fsp)}` : base;
}

/** 北京日期键 YYYY-MM-DD。 */
export function formatBeijingDateKey(value: number | Date = Date.now()): string {
  return formatBeijingDateTime(value).slice(0, 10);
}

/** 北京星期（0=周日）与当日已过分钟数。 */
export function getBeijingWallClock(value: number | Date = Date.now()): {
  dateKey: string;
  minutes: number;
  seconds: number;
  weekday: number;
} {
  const ms = typeof value === 'number' ? value : value.getTime();
  const date = new Date(ms + BEIJING_OFFSET_MS);
  return {
    dateKey: formatBeijingDateKey(ms),
    minutes: date.getUTCHours() * 60 + date.getUTCMinutes(),
    seconds: date.getUTCSeconds(),
    weekday: date.getUTCDay(),
  };
}

/**
 * 将数据库中的无时区北京 DATETIME 字符串解析为真实 Date。
 * 带 Z 或 ±HH:mm 的字符串按原偏移解析，避免二次 +8。
 */
export function parseBeijingDateTime(value: string | Date): Date {
  if (value instanceof Date) return value;
  const text = String(value ?? '').trim();
  if (!text) return new Date(Number.NaN);
  if (/[zZ]$/.test(text) || /[+-]\d{2}:?\d{2}$/.test(text)) return new Date(text);
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  return new Date(`${normalized}+08:00`);
}

/** 北京自然日的真实时刻边界 [start, nextDayStart)。 */
export function beijingDayRange(dateKey: string): { start: Date; endExclusive: Date } {
  return {
    start: parseBeijingDateTime(`${dateKey} 00:00:00`),
    endExclusive: new Date(parseBeijingDateTime(`${dateKey} 00:00:00`).getTime() + 24 * 60 * 60 * 1000),
  };
}

/** 查询边界：YYYY-MM-DD 按北京自然日；完整时间按自带偏移或北京墙钟解释。 */
export function parseBeijingBoundary(raw: string, isEnd: boolean): Date | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const range = beijingDayRange(text);
    return isEnd ? range.endExclusive : range.start;
  }
  const date = parseBeijingDateTime(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** JSON 响应使用的 +08:00 ISO 时间，例如 2026-12-14T22:57:50+08:00。 */
export function formatBeijingIso(value: Date): string {
  const wall = formatBeijingDateTime(value, 3);
  return `${wall.replace(' ', 'T')}+08:00`;
}

/** DTO 中可能已经是字符串的时间：统一转为 +08:00；空值原样返回 null。 */
export function toBeijingIso(value: Date | string | null | undefined): string | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : parseBeijingDateTime(value);
  return Number.isNaN(date.getTime()) ? String(value) : formatBeijingIso(date);
}

/** DATE 或 Date 的日历日；纯 YYYY-MM-DD 字符串不做时区换算。 */
export function toBeijingDateKey(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return formatBeijingDateKey(value);
}

/** 递归序列化响应中的真实 Date；不处理字符串，避免改写模型正文或日志 JSON。 */
export function serializeBeijingJson(value: any): any {
  if (value instanceof Date) return formatBeijingIso(value);
  if (Array.isArray(value)) return value.map(serializeBeijingJson);
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) result[key] = serializeBeijingJson(child);
    return result;
  }
  return value;
}
