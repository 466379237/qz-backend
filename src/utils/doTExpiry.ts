/**
 * 做T 记录有效期（交易日口径）
 *
 * 为什么需要这个模块：
 *   constants/doTParams.ts 明确「P0 不自动 EXPIRED，跨日仍为 OPEN/PARTIAL」，
 *   于是历史未完成做T会永久参与持股差额冲减，把真实持仓变动掩盖掉：
 *   三个月前挂着的反T，今天仍在「解释」你的持仓变化，账永远是平的。
 *   本模块把「有效期」收敛成唯一算法，供账务（computeOpenTAdjust）、
 *   看板（listStockShareQuantity）与对账（holdingReconcile）共用，禁止各处各写一套。
 *
 * 口径（与 docs/system/DOT-EXPIRY-RECONCILE-PLAN.md 第 3 节一致）：
 *   - 有效期按【交易日】计算，不用自然日：
 *     周五开仓 validDays=1 应到周五收盘失效，自然日会错算成周六。
 *   - trigger_params.validDays 为正整数时直接采用；
 *   - 0（长期有效）→ 用全局上限兜底，避免永久挂账；
 *   - 缺失 / 非法 → 用默认天数（日内做T当天收敛）；
 *   - 「有效期止」含开仓日算第 1 天，故 addTradingDays 取 validDays - 1。
 */
import { addTradingDays } from './tradingDays.js';
import { toDateKey } from './doTCommon.js';

/** 未填 validDays 时的默认有效期（交易日）：日内做T当天收敛 */
export const DOT_EXPIRY_DEFAULT_DAYS = 1;

/** validDays = 0（长期有效）的兜底上限（交易日），防止僵尸记录永久挂账 */
export const DOT_EXPIRY_MAX_DAYS = 10;

/**
 * 有效期收敛总开关默认值。
 * 关闭后回退旧口径（所有未完成记录都参与差额冲减），用于口径异常时紧急回退。
 */
export const DOT_EXPIRY_ENABLED_DEFAULT = true;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DoTExpiryOptions {
  /** validDays 缺失 / 非法时的回退天数（交易日） */
  defaultDays?: number;
  /** validDays = 0（长期有效）时的兜底上限（交易日） */
  maxDays?: number;
}

/**
 * 推导记录实际生效的有效期交易日数。
 *
 * 三态语义必须分开处理，不能共用一个 fallback：
 *   - 正整数 n  → n
 *   - 0         → maxDays（长期有效兜底）
 *   - 缺失/非法 → defaultDays
 */
export function resolveValidDays(triggerParams: unknown, options?: DoTExpiryOptions): number {
  const defaultDays = options?.defaultDays ?? DOT_EXPIRY_DEFAULT_DAYS;
  const maxDays = options?.maxDays ?? DOT_EXPIRY_MAX_DAYS;
  const raw = (triggerParams as Record<string, unknown> | null | undefined)?.['validDays'];
  const n = Number(raw);
  if (raw === null || raw === undefined || !Number.isInteger(n) || n < 0) return defaultDays;
  return n === 0 ? maxDays : n;
}

/**
 * 计算记录的「有效期止」（含开仓日算第 1 天，按交易日）。
 *
 * @param tradeDate 开仓交易日（DATE 列，可能是 Date 或 YYYY-MM-DD）
 * @param validDays 有效期交易日数
 * @returns YYYY-MM-DD；开仓日非法时返回空串（调用方按「已失效」处理）
 */
export function resolveExpiryDate(tradeDate: unknown, validDays: number): string {
  const base = toDateKey(tradeDate);
  if (!DATE_RE.test(base)) return '';
  const days = Number.isInteger(validDays) && validDays > 0 ? validDays : DOT_EXPIRY_DEFAULT_DAYS;
  if (days <= 1) return base;
  try {
    return addTradingDays(base, days - 1);
  } catch {
    // 节假日表越界等异常：保守回退到开仓当天，宁可早收敛也不放成僵尸
    return base;
  }
}

/**
 * 基准日是否仍在有效期内。
 *
 * @param expiryDate 有效期止（YYYY-MM-DD）
 * @param today      判定基准日（YYYY-MM-DD），用对账日而非自然日，
 *                   避免周六补传周五快照时把周五该收尾的记录误判为已过期
 */
export function isWithinExpiry(expiryDate: string, today: string): boolean {
  if (!DATE_RE.test(expiryDate) || !DATE_RE.test(today)) return false;
  return today <= expiryDate;
}

/** 逐条校验所需的记录字段（主表投影即可，不需要 fills） */
export interface DoTRecordValidityInput {
  tradeDate: unknown;
  triggerParams: unknown;
  openQty: number | string | null;
  closeQty: number | string | null;
  triggerMode?: string | null;
  baselineConvertedAt?: unknown;
}

export interface DoTRecordValidityResult {
  /** 是否计入「未过期未完成做T净额」 */
  valid: boolean;
  /** 未回归数量 openQty - closeQty（≤0 表示已平） */
  remainingQty: number;
  /** 有效期止（YYYY-MM-DD），不可判定时为空串 */
  expiryDate: string;
  /** 被排除的原因，便于看板与对账展示 */
  reason?: 'NO_REMAINING' | 'GRID' | 'CONVERTED' | 'EXPIRED';
}

/**
 * 单条做T记录的有效性判定（账务与看板共用同一口径）。
 *
 * 有效性 = 仍有剩余 ∧ 非网格 ∧ 未转基数 ∧ 未过有效期。
 * 状态（OPEN/PARTIAL）与软删除由调用方的查询条件负责，这里不重复判断。
 */
export function evaluateRecordValidity(
  row: DoTRecordValidityInput,
  today: string,
  options?: DoTExpiryOptions,
): DoTRecordValidityResult {
  const remainingQty = (Number(row.openQty) || 0) - (Number(row.closeQty) || 0);
  const validDays = resolveValidDays(row.triggerParams, options);
  const expiryDate = resolveExpiryDate(row.tradeDate, validDays);

  if (remainingQty <= 0) {
    return { valid: false, remainingQty: 0, expiryDate, reason: 'NO_REMAINING' };
  }
  if (String(row.triggerMode ?? '').toUpperCase() === 'GRID') {
    return { valid: false, remainingQty, expiryDate, reason: 'GRID' };
  }
  if (row.baselineConvertedAt !== null && row.baselineConvertedAt !== undefined) {
    return { valid: false, remainingQty, expiryDate, reason: 'CONVERTED' };
  }
  if (!isWithinExpiry(expiryDate, today)) {
    return { valid: false, remainingQty, expiryDate, reason: 'EXPIRED' };
  }
  return { valid: true, remainingQty, expiryDate };
}
