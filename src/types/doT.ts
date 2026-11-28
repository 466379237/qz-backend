import { createHash } from 'node:crypto';
import { classifySecurityType } from '../utils/securityType.js';
import {
  DOT_DIRECTION,
  DOT_IDEMPOTENCY_PRICE_DIGITS,
  DOT_SECURITY_TYPES,
  DOT_TARGET_MODE,
  tickOf,
} from '../constants/doTParams.js';
import type {
  DoTDirection,
  DoTSecurityType,
  DoTTargetMode,
} from '../constants/doTParams.js';

/**
 * 日内做T 草稿类型与唯一校验源
 *
 * 为什么只在这里校验：表单、聊天、接口三条入口最终都走同一份
 * normalizeDoTDraft + validateDoTDraft，前端只做必填提示，
 * 后端返回的中文错误才是唯一事实；禁止在前端再复制一套算价/校验。
 */

/** 自填费用（不填则用费率函数计算） */
export interface DoTDraftFees {
  commission?: number;
  stamp?: number;
  transfer?: number;
  other?: number;
}

/** 规范化后的草稿（必填项允许为 null，交由 validateDoTDraft 报错） */
export interface NormalizedDoTDraft {
  direction: DoTDirection | null;
  stockCode: string;
  stockName: string;
  securityType: DoTSecurityType;
  openPrice: number | null;
  openQty: number | null;
  /** 'YYYY-MM-DD 00:00:00'（首腿只登记日期，时间部分固定零点） */
  openTime: string | null;
  availableCash: number | null;
  targetMode: DoTTargetMode;
  targetRate: number | null;
  targetAmount: number | null;
  fees: DoTDraftFees | null;
  feeOverride: boolean;
  note: string | null;
  /**
   * 已成交标记：持股变动聊天提示登记的是「已经发生的买卖」，
   * 不再做买入后仓位上限 / 现金预留这类事前风控（否则会把已持有数量重复计入）。
   */
  alreadyExecuted: boolean;
  force: boolean;
}

/** 校验结果 */
export interface DoTDraftValidationResult {
  ok: boolean;
  errors: string[];
  draft: NormalizedDoTDraft;
}

const DATE_TIME_PATTERN =
  /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/;
/** 首腿登记只要求日期：允许前端直接提交 YYYY-MM-DD，统一补 00:00:00 */
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

/** 本地时间格式化 YYYY-MM-DD HH:mm:ss（与项目既有 formatLocalDateTime 口径一致） */
function formatLocalDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 把 Date / 字符串统一成 'YYYY-MM-DD HH:mm:ss'；非法返回 null */
export function normalizeDateTime(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : formatLocalDateTime(value);
  }
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  const match = raw.match(DATE_TIME_PATTERN);
  if (match) {
    const [, y, mo, d, h, mi, s] = match;
    const date = new Date(
      Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0),
    );
    // 反向核对，拦截 2 月 30 日、25 点这类非法值（JS Date 会自动进位）
    if (
      date.getFullYear() !== Number(y)
      || date.getMonth() !== Number(mo) - 1
      || date.getDate() !== Number(d)
      || date.getHours() !== Number(h)
      || date.getMinutes() !== Number(mi)
    ) return null;
    return formatLocalDateTime(date);
  }
  const dateOnly = raw.match(DATE_ONLY_PATTERN);
  if (dateOnly) {
    const [, y, mo, d] = dateOnly;
    const date = new Date(Number(y), Number(mo) - 1, Number(d), 0, 0, 0);
    if (
      date.getFullYear() !== Number(y)
      || date.getMonth() !== Number(mo) - 1
      || date.getDate() !== Number(d)
    ) return null;
    return formatLocalDateTime(date);
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : formatLocalDateTime(parsed);
}

/** 字符串/数字安全转 number，空值返回 null */
function toNumberOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 字符串安全转 trim 后的字符串 */
function toTrimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : (value === undefined || value === null ? '' : String(value).trim());
}

/** 规范化方向，非法返回 null */
function normalizeDirection(value: unknown): DoTDirection | null {
  const raw = toTrimmed(value).toUpperCase();
  if (raw === DOT_DIRECTION.SELL_FIRST || raw === DOT_DIRECTION.BUY_FIRST) return raw;
  return null;
}

/** 规范化证券类型（缺省按代码规则推断） */
function normalizeSecurityType(value: unknown, stockCode: string): DoTSecurityType {
  const raw = toTrimmed(value).toUpperCase();
  const hit = DOT_SECURITY_TYPES.find((item) => item === raw);
  if (hit) return hit;
  return classifySecurityType(stockCode);
}

/** 规范化目标口径：缺省 RATE，非法值保留原样由校验报错 */
function normalizeTargetMode(value: unknown): DoTTargetMode {
  const raw = toTrimmed(value).toUpperCase();
  return raw === DOT_TARGET_MODE.AMOUNT ? DOT_TARGET_MODE.AMOUNT : DOT_TARGET_MODE.RATE;
}

/** 规范化费用对象；全空返回 null */
function normalizeFees(value: unknown): DoTDraftFees | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const fee: DoTDraftFees = {
    commission: toNumberOrNull(raw.commission) ?? undefined,
    stamp: toNumberOrNull(raw.stamp) ?? undefined,
    transfer: toNumberOrNull(raw.transfer) ?? undefined,
    other: toNumberOrNull(raw.other) ?? undefined,
  };
  const hasAny = Object.values(fee).some((item) => item !== undefined);
  return hasAny ? fee : null;
}

/**
 * 规范化输入（去空格、数字化、时间统一、默认值）
 * 不做业务判断，仅把「用户输入」变成可比较的结构；缺失项保留 null。
 */
export function normalizeDoTDraft(input: unknown): NormalizedDoTDraft {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const stockCode = toTrimmed(raw.stockCode);
  // 首腿只登记日期：无论调用方传日期还是完整时刻，统一归到当天 00:00:00
  const rawOpenTime = normalizeDateTime(raw.openTime) ?? normalizeDateTime(raw.filledAt);
  const openTime = rawOpenTime ? `${rawOpenTime.slice(0, 10)} 00:00:00` : null;
  return {
    direction: normalizeDirection(raw.direction),
    stockCode,
    stockName: toTrimmed(raw.stockName),
    securityType: normalizeSecurityType(raw.securityType, stockCode),
    openPrice: toNumberOrNull(raw.openPrice),
    openQty: toNumberOrNull(raw.openQty),
    openTime,
    availableCash: toNumberOrNull(raw.availableCash),
    targetMode: normalizeTargetMode(raw.targetMode),
    targetRate: toNumberOrNull(raw.targetRate),
    targetAmount: toNumberOrNull(raw.targetAmount),
    fees: normalizeFees(raw.fees),
    feeOverride: Boolean(raw.feeOverride),
    note: toTrimmed(raw.note) || null,
    alreadyExecuted: Boolean(raw.alreadyExecuted),
    force: Boolean(raw.force),
  };
}

/**
 * 校验规范化草稿（唯一校验源）
 * 返回中文错误，前端直接展示；出现任一错误即拒绝落库。
 */
export function validateDoTDraft(input: unknown): DoTDraftValidationResult {
  const draft = normalizeDoTDraft(input);
  const errors: string[] = [];

  if (!draft.direction) {
    errors.push('请选择做T方向（反T：先卖后买 / 正T：先买后卖）');
  }
  if (!draft.stockCode) {
    errors.push('请填写股票代码');
  } else if (!/^\d{6}$/.test(draft.stockCode)) {
    errors.push('股票代码需为 6 位数字');
  }

  if (draft.openPrice === null) {
    errors.push('请填写首腿成交价');
  } else if (draft.openPrice <= 0) {
    errors.push('首腿成交价必须大于 0');
  } else if (draft.stockCode) {
    const tick = tickOf(draft.securityType);
    const steps = draft.openPrice / tick;
    if (Math.abs(steps - Math.round(steps)) > 1e-6) {
      errors.push('首腿成交价不符合最小价位（股票 0.01 元、ETF/可转债 0.001 元）');
    }
  }

  if (draft.openQty === null) {
    errors.push('请填写首腿数量');
  } else if (!Number.isInteger(draft.openQty) || draft.openQty <= 0) {
    errors.push('首腿数量必须为正整数');
  } else if (draft.securityType === 'STOCK' && draft.openQty % 100 !== 0) {
    errors.push('股票数量必须为 100 的整数倍');
  }

  if (!draft.openTime) {
    errors.push('登记日期格式无效，应为 YYYY-MM-DD');
  }

  // 正T 需要可用资金做开仓校验（P0 由用户手填，不做资金账本）
  if (draft.direction === DOT_DIRECTION.BUY_FIRST) {
    if (draft.availableCash === null) {
      errors.push('正T 需填写可用资金');
    } else if (draft.availableCash <= 0) {
      errors.push('可用资金必须大于 0');
    }
  }

  if (draft.targetMode === DOT_TARGET_MODE.RATE) {
    if (draft.targetRate === null) {
      errors.push('请填写目标收益率');
    } else if (draft.targetRate <= 0) {
      errors.push('目标收益率必须大于 0');
    }
  } else if (draft.targetAmount === null) {
    errors.push('请填写目标金额');
  } else if (draft.targetAmount <= 0) {
    errors.push('目标金额必须大于 0');
  }

  if (draft.fees) {
    for (const value of Object.values(draft.fees)) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        errors.push('自填费用不能为负数');
        break;
      }
    }
  }

  if (draft.note && draft.note.length > 255) {
    errors.push('备注不能超过 255 字');
  }

  return { ok: errors.length === 0, errors, draft };
}

/** 幂等键输入 */
export interface DoTIdempotencyInput {
  userId: number;
  stockCode: string;
  direction: DoTDirection;
  openPrice: number;
  openQty: number;
  /** Date 或 'YYYY-MM-DD HH:mm(:ss)' */
  openTime: string | Date;
}

/**
 * 生成幂等键：sha256(userId|stockCode|direction|openPrice(3 位)|openQty|openTime 分钟)
 * 同一组字段重复提交（双击/网络重试）必须命中同一键；跨分钟重试视为新记录。
 */
export function buildIdempotencyKey(input: DoTIdempotencyInput): string {
  const userId = Number(input.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('幂等键生成失败：userId 无效');
  }
  const stockCode = String(input.stockCode ?? '').trim();
  if (!stockCode) throw new Error('幂等键生成失败：股票代码为空');
  const openQty = Number(input.openQty);
  if (!Number.isFinite(openQty) || openQty <= 0) {
    throw new Error('幂等键生成失败：首腿数量无效');
  }
  const openPrice = Number(input.openPrice);
  if (!Number.isFinite(openPrice) || openPrice <= 0) {
    throw new Error('幂等键生成失败：首腿价格无效');
  }
  const time = normalizeDateTime(input.openTime);
  if (!time) throw new Error('幂等键生成失败：成交时间无效');
  // 时间取到分钟（同一分钟内重试命中同一键）
  const minute = time.slice(0, 16);

  const payload = [
    userId,
    stockCode,
    input.direction,
    openPrice.toFixed(DOT_IDEMPOTENCY_PRICE_DIGITS),
    openQty,
    minute,
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}
