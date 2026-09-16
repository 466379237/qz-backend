/**
 * A 股交易日工具（周末 + 法定节假日）
 * 节假日数据与前端 qz-web/src/utils/holidays.js 对齐（2025–2027）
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

/** 节假日定义：名称 + 日期列表 */
const HOLIDAYS: Array<{ name: string; dates: string[] }> = [
  // ==== 2025 年 ====
  { name: '元旦', dates: ['2025-01-01'] },
  { name: '春节', dates: generateDateRange('2025-01-28', '2025-02-04') },
  { name: '清明节', dates: generateDateRange('2025-04-04', '2025-04-06') },
  { name: '劳动节', dates: generateDateRange('2025-05-01', '2025-05-05') },
  { name: '端午节', dates: generateDateRange('2025-05-31', '2025-06-02') },
  { name: '中秋节', dates: generateDateRange('2025-10-01', '2025-10-08') },

  // ==== 2026 年 ====
  { name: '元旦', dates: generateDateRange('2026-01-01', '2026-01-03') },
  { name: '春节', dates: generateDateRange('2026-02-17', '2026-02-23') },
  { name: '清明节', dates: generateDateRange('2026-04-05', '2026-04-07') },
  { name: '劳动节', dates: generateDateRange('2026-05-01', '2026-05-05') },
  { name: '端午节', dates: generateDateRange('2026-06-19', '2026-06-21') },
  { name: '中秋节', dates: generateDateRange('2026-10-01', '2026-10-08') },

  // ==== 2027 年 ====
  { name: '元旦', dates: generateDateRange('2027-01-01', '2027-01-03') },
  { name: '春节', dates: generateDateRange('2027-02-06', '2027-02-12') },
  { name: '清明节', dates: generateDateRange('2027-04-05', '2027-04-07') },
  { name: '劳动节', dates: generateDateRange('2027-05-01', '2027-05-05') },
  { name: '端午节', dates: generateDateRange('2027-06-09', '2027-06-11') },
  { name: '中秋节', dates: generateDateRange('2027-09-15', '2027-09-17') },
  { name: '国庆节', dates: generateDateRange('2027-10-01', '2027-10-07') },
];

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
