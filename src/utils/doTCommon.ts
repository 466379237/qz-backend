import { roundMoney } from '../modules/data-analysis/providers/business/doT.provider.js';

/**
 * 日内做T 公共工具（错误类型 + 出参格式化 + 日期/数值转换）
 *
 * 为什么单独抽出：记录写入与列表查询两个服务都要用同一套格式化口径，
 * 复制两份会出现「详情与列表数值不一致」的经典问题。
 */

/** 业务错误：code 与项目既有响应码一致（1001 参数 / 1005 不存在 / 2001 业务拒绝） */
export class DoTError extends Error {
  code: number;
  details?: Record<string, unknown>;

  constructor(code: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DoTError';
    this.code = code;
    this.details = details;
  }
}

/** 本地时间格式化 YYYY-MM-DD HH:mm:ss（与项目其它模块口径一致） */
export function formatLocalDateTime(value: unknown): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 把 DATE 列（drizzle 默认返回 Date）统一成 YYYY-MM-DD */
export function toDateKey(value: unknown): string {
  if (value instanceof Date) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  return String(value ?? '').slice(0, 10);
}

/**
 * 把 YYYY-MM-DD 转成本地当日 00:00:00。
 *
 * 关键口径：trade_date 是 MySQL DATE 列，驱动读出来是当日 00:00:00、比较时也会被提升为 00:00:00，
 * 因此「当天」的下界必须也是 00:00:00（曾用正午 12:00 做下界，导致 dateFrom=当天 恒不命中）。
 * 该值同时用于写入 DATE 列（MySQL 只保留日期部分，不影响落库结果）。
 */
export function dateKeyToDayStart(value: string): Date {
  return new Date(`${value}T00:00:00`);
}

/** 当日 23:59:59.999（「当天」的上界；同一天内的所有比较统一使用 [dayStart, dayEnd] 区间） */
export function dateKeyToDayEnd(value: string): Date {
  return new Date(`${value}T23:59:59.999`);
}

/** 校验日期筛选参数格式，非法直接拒绝，避免 Invalid Date 传到 SQL */
export function assertDateKey(value: string | undefined, label: string): void {
  if (!value) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(dateKeyToDayStart(value).getTime())) {
    throw new DoTError(1001, `${label} 日期格式无效，应为 YYYY-MM-DD`);
  }
}

export function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function nullableNum(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function moneyStr(value: number): string {
  return value.toFixed(2);
}

export function priceStr(value: number): string {
  return value.toFixed(3);
}

export function rateStr(value: number): string {
  return value.toFixed(4);
}

/** 判断是否为 MySQL 唯一键冲突 */
export function isDuplicateKeyError(err: any): boolean {
  return err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062;
}

/**
 * 是否处于 A 股连续竞价时段（本地时间 09:30–11:30 / 13:00–15:00）
 *
 * 为什么单独抽一份：列表取价、监控巡检、监听巡检三处都要用同一门禁；
 * 非交易时段必须零请求（集合竞价/午休/收盘后取价既无意义也浪费行情额度）。
 * 交易日判断由调用方用 isTradingDay 另行把关（本函数只判时段）。
 */
export function isTradingSession(date: Date): boolean {
  const minutes = date.getHours() * 60 + date.getMinutes();
  return (minutes >= 9 * 60 + 30 && minutes < 11 * 60 + 30)
    || (minutes >= 13 * 60 && minutes < 15 * 60);
}

/** JSON 列可能是对象或字符串，统一成对象；空值返回 null */
function parseJsonObject(value: unknown): Record<string, any> | null {
  if (!value) return null;
  if (typeof value === 'object') return value as Record<string, any>;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, any> : null;
  } catch {
    return null;
  }
}

/** 记录统一出参格式化（详情 / 列表共用，列表投影缺的字段会返回 null） */
export function formatDoTRecord(row: any) {
  return {
    id: row.id,
    uuid: row.uuid,
    stockCode: row.stockCode,
    stockName: row.stockName,
    securityType: row.securityType,
    tradeDate: toDateKey(row.tradeDate),
    direction: row.direction,
    openSide: row.openSide,
    openPrice: num(row.openPrice),
    openQty: num(row.openQty),
    openAmount: num(row.openAmount),
    openTime: formatLocalDateTime(row.openTime),
    openSource: row.openSource,
    openFee: {
      commission: num(row.openFeeCommission),
      stamp: num(row.openFeeStamp),
      transfer: num(row.openFeeTransfer),
      other: num(row.openFeeOther),
      total: roundMoney(
        num(row.openFeeCommission) + num(row.openFeeStamp)
        + num(row.openFeeTransfer) + num(row.openFeeOther),
      ),
    },
    feeOverride: Boolean(row.feeOverride),
    targetMode: row.targetMode,
    targetRate: nullableNum(row.targetRate),
    targetAmount: nullableNum(row.targetAmount),
    breakevenClosePrice: num(row.breakevenClosePrice),
    targetClosePrice: num(row.targetClosePrice),
    holdingQtyAtOpen: nullableNum(row.holdingQtyAtOpen),
    frozenQtyAtOpen: nullableNum(row.frozenQtyAtOpen),
    availableQtyAtOpen: nullableNum(row.availableQtyAtOpen),
    availableCashAtOpen: nullableNum(row.availableCashAtOpen),
    positionRatioAfterOpen: nullableNum(row.positionRatioAfterOpen),
    closeQty: num(row.closeQty),
    remainingQty: num(row.openQty) - num(row.closeQty),
    closeAvgPrice: nullableNum(row.closeAvgPrice),
    closeAmount: num(row.closeAmount),
    closeFee: num(row.closeFee),
    closeTime: formatLocalDateTime(row.closeTime),
    status: row.status,
    realizedProfit: nullableNum(row.realizedProfit),
    realizedProfitRate: nullableNum(row.realizedProfitRate),
    costDilution: nullableNum(row.costDilution),
    closePrice: nullableNum(row.closePrice),
    forcedByUser: Boolean(row.forcedByUser),
    sourceChannel: row.sourceChannel,
    conditionOrderStatus: row.conditionOrderStatus,
    conditionOrderNote: row.conditionOrderNote ?? null,
    conditionOrderUpdatedAt: formatLocalDateTime(row.conditionOrderUpdatedAt),
    // 条件单：列表/详情展示优先读 triggerParams，旧三列作为历史数据兜底
    triggerMode: row.triggerMode ?? null,
    triggerParams: parseJsonObject(row.triggerParams),
    triggerMonitorPrice: nullableNum(row.triggerMonitorPrice),
    triggerPct: nullableNum(row.triggerPct),
    triggerTargetPrice: nullableNum(row.triggerTargetPrice),
    trainingOrderId: row.trainingOrderId ? Number(row.trainingOrderId) : null,
    /** 已转为基数的时间；非空表示这笔做T数已并入基数，前端不再给「转换」入口 */
    baselineConvertedAt: formatLocalDateTime(row.baselineConvertedAt),
    note: row.note ?? null,
    createdAt: formatLocalDateTime(row.createdAt),
    updatedAt: formatLocalDateTime(row.updatedAt),
  };
}

/** 成交明细出参格式化 */
export function formatDoTFill(row: any) {
  return {
    id: row.id,
    uuid: row.uuid,
    leg: row.leg,
    side: row.side,
    price: num(row.price),
    qty: num(row.qty),
    amount: num(row.amount),
    fee: {
      commission: num(row.feeCommission),
      stamp: num(row.feeStamp),
      transfer: num(row.feeTransfer),
      other: num(row.feeOther),
      total: roundMoney(num(row.feeCommission) + num(row.feeStamp) + num(row.feeTransfer) + num(row.feeOther)),
    },
    filledAt: formatLocalDateTime(row.filledAt),
    source: row.source,
    note: row.note ?? null,
  };
}
