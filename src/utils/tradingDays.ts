/**
 * A 股交易日工具（周末 + 法定节假日）
 * 节假日数据与前端 qz-web/src/utils/holidays.js 保持一致（2025–2027）：
 *   2025 年依国办发明电〔2024〕12号、2026 年依国办发明电〔2025〕7号；
 *   2027 年官方通知尚未发布，为按放假规律推算值，发布后须前后端同步校正
 * 仅包含休假日，不包含调休上班的周末（交易所周末仍休市）
 */

/** 生成日期范围数组（含起止日） */
function generateDateRange(start: string, end: string): string[] {
  const result: string[] = [];
  const current = new Date(`${start}T00:00:00`);
  const endDate = new Date(`${end}T00:00:00`);
  while (current <= endDate) {
    result.push(formatDate(current));
    current.setDate(current.getDate() + 1);
  }
  return result;
}

/** 格式化日期为 YYYY-MM-DD */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 节假日定义：名称 + 日期列表（与前端 holidays.js 逐条一致） */
const HOLIDAYS: Array<{ name: string; dates: string[] }> = [
  // ==== 2025 年 ====
  { name: '元旦', dates: ['2025-01-01'] },
  { name: '春节', dates: generateDateRange('2025-01-28', '2025-02-04') },
  { name: '清明节', dates: generateDateRange('2025-04-04', '2025-04-06') },
  { name: '劳动节', dates: generateDateRange('2025-05-01', '2025-05-05') },
  { name: '端午节', dates: generateDateRange('2025-05-31', '2025-06-02') },
  { name: '国庆节', dates: [...generateDateRange('2025-10-01', '2025-10-05'), ...generateDateRange('2025-10-07', '2025-10-08')] },
  { name: '中秋节', dates: ['2025-10-06'] },

  // ==== 2026 年 ====
  { name: '元旦', dates: generateDateRange('2026-01-01', '2026-01-03') },
  { name: '春节', dates: generateDateRange('2026-02-15', '2026-02-23') },
  { name: '清明节', dates: generateDateRange('2026-04-04', '2026-04-06') },
  { name: '劳动节', dates: generateDateRange('2026-05-01', '2026-05-05') },
  { name: '端午节', dates: generateDateRange('2026-06-19', '2026-06-21') },
  { name: '中秋节', dates: generateDateRange('2026-09-25', '2026-09-27') },
  { name: '国庆节', dates: generateDateRange('2026-10-01', '2026-10-07') },

  // ==== 2027 年 ====
  { name: '元旦', dates: generateDateRange('2027-01-01', '2027-01-03') },
  { name: '春节', dates: generateDateRange('2027-02-06', '2027-02-12') },
  { name: '清明节', dates: generateDateRange('2027-04-05', '2027-04-07') },
  { name: '劳动节', dates: generateDateRange('2027-05-01', '2027-05-05') },
  { name: '端午节', dates: generateDateRange('2027-06-09', '2027-06-11') },
  { name: '中秋节', dates: generateDateRange('2027-09-15', '2027-09-17') },
  { name: '国庆节', dates: generateDateRange('2027-10-01', '2027-10-07') },
];

/**
 * 节假日数据覆盖到的最新年份
 * 2027 为推算值（官方通知未发布），2028 起缺失；补数据时同步更新此常量。
 * 服务端启动会依据它打印维护提醒，避免 2028 年后节假日被误判为交易日。
 */
export const HOLIDAY_DATA_END_YEAR = 2027;

/** 节假日 Set（YYYY-MM-DD） */
const HOLIDAY_SET = new Set<string>();
for (const h of HOLIDAYS) {
  for (const d of h.dates) {
    HOLIDAY_SET.add(d);
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 解析 YYYY-MM-DD 为本地 Date（正午避免时区边界问题） */
function parseDate(dateStr: string): Date {
  return new Date(`${dateStr}T12:00:00`);
}

/** 是否为 A 股交易日（非周末且非法定节假日） */
export function isTradingDay(dateStr: string): boolean {
  if (!DATE_RE.test(dateStr)) return false;
  const d = parseDate(dateStr);
  const day = d.getDay();
  if (day === 0 || day === 6) return false;
  if (HOLIDAY_SET.has(dateStr)) return false;
  return true;
}

/**
 * 返回 dateStr 之后的下一个交易日
 * @param dateStr YYYY-MM-DD
 */
export function nextTradingDay(dateStr: string): string {
  if (!DATE_RE.test(dateStr)) {
    throw new Error(`日期格式无效: ${dateStr}`);
  }
  const d = parseDate(dateStr);
  for (let i = 0; i < 30; i++) {
    d.setDate(d.getDate() + 1);
    const next = formatDate(d);
    if (isTradingDay(next)) return next;
  }
  throw new Error(`无法在 ${dateStr} 之后 30 天内找到下一交易日`);
}

/**
 * 返回 dateStr 之前的上一个交易日
 * @param dateStr YYYY-MM-DD
 */
export function prevTradingDay(dateStr: string): string {
  if (!DATE_RE.test(dateStr)) {
    throw new Error(`日期格式无效: ${dateStr}`);
  }
  const d = parseDate(dateStr);
  for (let i = 0; i < 30; i++) {
    d.setDate(d.getDate() - 1);
    const prev = formatDate(d);
    if (isTradingDay(prev)) return prev;
  }
  throw new Error(`无法在 ${dateStr} 之前 30 天内找到上一交易日`);
}

/**
 * 返回 dateStr 之后第 n 个交易日（n=1 等价于 nextTradingDay）
 * 用途：买入计划 valid_until = addTradingDays(valid_from, days - 1)。
 * @param dateStr YYYY-MM-DD
 * @param n 交易日个数，必须为正整数
 */
export function addTradingDays(dateStr: string, n: number): string {
  if (!DATE_RE.test(dateStr)) {
    throw new Error(`日期格式无效: ${dateStr}`);
  }
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`交易日个数必须为正整数: ${n}`);
  }
  let cursor = dateStr;
  for (let i = 0; i < n; i++) {
    cursor = nextTradingDay(cursor);
  }
  return cursor;
}

/**
 * 最近交易日：dateStr 当天为交易日则返回自身，否则返回上一个交易日
 * @param dateStr 基准日 YYYY-MM-DD，缺省为服务器本地今天
 */
export function latestTradingDay(dateStr?: string): string {
  const base = dateStr || formatDate(new Date());
  if (!DATE_RE.test(base)) {
    throw new Error(`日期格式无效: ${base}`);
  }
  return isTradingDay(base) ? base : prevTradingDay(base);
}

/**
 * 校验 importDate 是否为 prevDate 的下一个交易日
 * @returns 通过时返回 null；失败返回中文错误信息
 */
export function assertConsecutiveTradingDays(
  prevDate: string,
  importDate: string,
): string | null {
  if (!DATE_RE.test(prevDate) || !DATE_RE.test(importDate)) {
    return '日期格式无效，应为 YYYY-MM-DD';
  }
  const expected = nextTradingDay(prevDate);
  if (importDate === expected) return null;
  return (
    `导入日 ${importDate} 与上一复盘日 ${prevDate} 不连续：` +
    `期望下一交易日为 ${expected}（须逐交易日导入，周末与节假日自动跳过）`
  );
}

/** 复盘周期：周复盘 / 月复盘（统一工作流 period_review_v1） */
export type ReviewPeriod = 'week' | 'month';

/**
 * 复盘「回顾」窗口（内容 A 热点 / B 个股统计用）：
 * - week：本周一 → 最近交易日
 * - month：最近交易日往前推 1 个自然月 → 最近交易日
 * 周/月共用同一算法，仅窗口不同，保证统计口径一致。
 */
export function getReviewPeriodRange(period: ReviewPeriod, baseDate?: string): { start: string; end: string } {
  const end = latestTradingDay(baseDate);
  const endDate = parseDate(end);
  const startDate = new Date(endDate);
  if (period === 'week') {
    const day = endDate.getDay();
    startDate.setDate(startDate.getDate() + (day === 0 ? -6 : 1 - day)); // 本周一
  } else {
    startDate.setMonth(startDate.getMonth() - 1); // 近一月
  }
  return { start: formatDate(startDate), end };
}

/**
 * 复盘「前瞻」窗口（内容 C 未来事件用）：今天 → 未来一周 / 未来一月。
 * 与回顾窗口区分：C 块梳理的是即将发生的事件/政策/催化。
 */
export function getForwardPeriodRange(period: ReviewPeriod, baseDate?: string): { start: string; end: string } {
  const start = baseDate && DATE_RE.test(baseDate) ? baseDate : formatDate(new Date());
  const d = parseDate(start);
  if (period === 'week') d.setDate(d.getDate() + 7);
  else d.setMonth(d.getMonth() + 1);
  return { start, end: formatDate(d) };
}

/** 取窗口内的法定节假日（含名称），供复盘事件块「节假日」来源使用 */
export function getHolidaysInRange(start: string, end: string): Array<{ name: string; date: string }> {
  const out: Array<{ name: string; date: string }> = [];
  for (const h of HOLIDAYS) {
    for (const d of h.dates) {
      if (d >= start && d <= end) out.push({ name: h.name, date: d });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
