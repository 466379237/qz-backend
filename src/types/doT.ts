import { createHash } from 'node:crypto';
import { classifySecurityType } from '../utils/securityType.js';
import {
  DOT_DIRECTION,
  DOT_IDEMPOTENCY_PRICE_DIGITS,
  DOT_LOT_BY_SECURITY,
  DOT_SECURITY_TYPES,
  DOT_TARGET_MODE,
  DOT_TRIGGER_MODE,
  tickOf,
} from '../constants/doTParams.js';
import {
  CONDITION_ORDER_UNLIMITED_FILLS,
  TRAINING_BOUNCE_MAX_PCT,
  TRAINING_BOUNCE_MIN_PCT,
  TRAINING_GRID_MAX_STEP_PCT,
  TRAINING_GRID_MIN_STEP_PCT,
  TRAINING_PULLBACK_MAX_PCT,
  TRAINING_PULLBACK_MIN_PCT,
  TRAINING_TP_PCT_MAX,
  isLoopableConditionMode,
} from '../constants/trainingParams.js';
import type {
  DoTDirection,
  DoTSecurityType,
  DoTTargetMode,
  DoTTriggerMode,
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
  /** 触发条件（可空）：DIP_BUY / PULLBACK_SELL / RISE_SELL / GRID / TP_SL */
  triggerMode: DoTTriggerMode | null;
  /** 条件单参数：与股感训练 trigger_params 同名同义（validDays/repeatPolicy/maxFills + 模式专属字段） */
  triggerParams: Record<string, any> | null;
  /** 触发条件-监控价 */
  triggerMonitorPrice: number | null;
  /** 触发条件-幅度(%)，限 (0,100] */
  triggerPct: number | null;
  /** 触发条件-目标价 */
  triggerTargetPrice: number | null;
  /** 来源训练条件单 id */
  trainingOrderId: number | null;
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

/** 规范化触发条件：枚举外一律置空（触发条件是可选记录项，不阻断登记） */
function normalizeTriggerMode(value: unknown): DoTTriggerMode | null {
  const raw = toTrimmed(value).toUpperCase();
  const hit = Object.values(DOT_TRIGGER_MODE).find((item) => item === raw);
  return hit ?? null;
}

/** 触发幅度：只接受 (0,100] */
function normalizeTriggerPct(value: unknown): number | null {
  const n = toNumberOrNull(value);
  if (n === null || n <= 0 || n > 100) return null;
  return n;
}

/** 正整数（训练条件单 id） */
function normalizePositiveInt(value: unknown): number | null {
  const n = toNumberOrNull(value);
  if (n === null || !Number.isInteger(n) || n <= 0) return null;
  return n;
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

/** 条件单通用字段（与股感训练 trigger_params 同名；不区分模式） */
const TRIGGER_COMMON_KEYS = ['validDays', 'repeatPolicy', 'maxFills'];

function enumOr(value: unknown, allowed: string[], fallback: string): string {
  const raw = toTrimmed(value);
  return allowed.includes(raw) ? raw : fallback;
}

function normalizeValidDays(value: unknown): number {
  const n = toNumberOrNull(value);
  if (n === null) return 5;
  return Number.isInteger(n) && n >= 0 ? n : 5;
}

/**
 * 旧版 trigger* 字段 → 训练同名字段（兼容旧确认单快照与技能输出）
 * 新确认单直接提交 triggerParams，不会走这里。
 */
function legacyTriggerParams(mode: DoTTriggerMode | null, raw: Record<string, unknown>): Record<string, any> {
  const monitor = toNumberOrNull(raw.triggerMonitorPrice);
  const pct = toNumberOrNull(raw.triggerPct);
  const target = toNumberOrNull(raw.triggerTargetPrice);
  const params: Record<string, any> = {
    validDays: 5,
    repeatPolicy: 'once',
    maxFills: 1,
  };
  if (mode === DOT_TRIGGER_MODE.DIP_BUY) {
    Object.assign(params, { monitorPrice: monitor, bouncePct: pct, priceMode: 'trigger' });
  } else if (mode === DOT_TRIGGER_MODE.PULLBACK_SELL) {
    Object.assign(params, { monitorPrice: monitor, pullbackPct: pct, priceMode: 'trigger' });
  } else if (mode === DOT_TRIGGER_MODE.RISE_SELL) {
    Object.assign(params, { riseType: 'price', basis: 'high', targetPrice: target });
  } else if (mode === DOT_TRIGGER_MODE.TP_SL) {
    Object.assign(params, { tpMode: 'price', tpPrice: target, slMode: 'pct' });
  } else if (mode === DOT_TRIGGER_MODE.GRID) {
    Object.assign(params, {
      stepType: 'pct',
      basePrice: monitor,
      riseStepValue: pct,
      fallStepValue: pct,
    });
  }
  return params;
}

/** triggerParams 入参优先；缺失的键用旧字段兜底 */
function mergeTriggerParams(mode: DoTTriggerMode | null, raw: Record<string, unknown>): Record<string, any> {
  const legacy = legacyTriggerParams(mode, raw);
  const provided = raw.triggerParams;
  if (!provided || typeof provided !== 'object') return legacy;
  return { ...legacy, ...(provided as Record<string, any>) };
}

/** 按模式白名单规范化条件单参数（与股感训练同名，数字/布尔/枚举统一） */
function normalizeTriggerParams(
  mode: DoTTriggerMode | null,
  input: Record<string, any>,
): Record<string, any> | null {
  if (!mode) return null;
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, any>;
  const num = (key: string) => toNumberOrNull(src[key]);
  // 规则：仅网格循环执行（不限次数），其余模式单次执行；两处入口统一在此收敛
  const loopable = isLoopableConditionMode(mode);
  const common = {
    validDays: normalizeValidDays(src.validDays),
    repeatPolicy: loopable ? 'repeat' : 'once',
    maxFills: loopable ? CONDITION_ORDER_UNLIMITED_FILLS : 1,
  };

  if (mode === DOT_TRIGGER_MODE.GRID) {
    return {
      ...common,
      stepType: enumOr(src.stepType, ['price', 'pct', 'dayPct'], 'pct'),
      basePrice: num('basePrice'),
      riseStepValue: num('riseStepValue'),
      fallStepValue: num('fallStepValue'),
      lower: num('lower'),
      upper: num('upper'),
      multipleOrder: src.multipleOrder === true,
      buyQty: num('buyQty'),
      sellQty: num('sellQty'),
      buyPriceType: enumOr(src.buyPriceType, ['trigger', 'close'], 'trigger'),
      sellPriceType: enumOr(src.sellPriceType, ['trigger', 'close'], 'trigger'),
    };
  }
  if (mode === DOT_TRIGGER_MODE.TP_SL) {
    return {
      ...common,
      basePrice: num('basePrice'),
      tpMode: enumOr(src.tpMode, ['pct', 'price'], 'pct'),
      tpPct: num('tpPct'),
      tpPrice: num('tpPrice'),
      tpTrailing: src.tpTrailing === true,
      tpTrailingPct: num('tpTrailingPct'),
      slMode: enumOr(src.slMode, ['pct', 'price'], 'pct'),
      slPct: num('slPct'),
      slPrice: num('slPrice'),
      orderPriceType: enumOr(src.orderPriceType, ['trigger', 'custom'], 'trigger'),
      tpOrderPrice: num('tpOrderPrice'),
      slOrderPrice: num('slOrderPrice'),
    };
  }
  if (mode === DOT_TRIGGER_MODE.PULLBACK_SELL) {
    return {
      ...common,
      monitorPrice: num('monitorPrice'),
      pullbackPct: num('pullbackPct'),
      priceMode: enumOr(src.priceMode, ['trigger', 'close'], 'trigger'),
    };
  }
  if (mode === DOT_TRIGGER_MODE.DIP_BUY) {
    return {
      ...common,
      monitorPrice: num('monitorPrice'),
      bouncePct: num('bouncePct'),
      priceMode: enumOr(src.priceMode, ['trigger', 'close'], 'trigger'),
    };
  }
  if (mode === DOT_TRIGGER_MODE.RISE_SELL) {
    return {
      ...common,
      riseType: enumOr(src.riseType, ['price', 'gain'], 'price'),
      basis: enumOr(src.basis, ['high', 'close'], 'high'),
      targetPrice: num('targetPrice'),
      gainPct: num('gainPct'),
    };
  }
  return null;
}

/**
 * 校验条件单参数（结构/取值，与股感训练口径一致）
 * 不做交易账户校验（该记录只留痕，不进入训练引擎）。
 */
function validateTriggerParams(draft: NormalizedDoTDraft, errors: string[]): void {
  const params = draft.triggerParams;
  if (!draft.triggerMode) {
    // 未选条件单却带了模式专属参数：提示先选类型（通用字段有默认值，不算填了参数）
    const filled = params
      ? Object.keys(params).some((key) => !TRIGGER_COMMON_KEYS.includes(key) && params[key] !== null)
      : false;
    if (filled) errors.push('请选择条件单类型');
    return;
  }

  const p = params ?? {};
  const valueOf = (key: string) => {
    const n = toNumberOrNull(p[key]);
    return n === null ? 0 : n;
  };
  const lot = DOT_LOT_BY_SECURITY[draft.securityType] ?? 100;
  const checkQty = (value: number, label: string) => {
    if (!Number.isInteger(value) || value <= 0) {
      errors.push(`${label}必须为正整数`);
      return;
    }
    if (value % lot !== 0) errors.push(`${label}必须为 ${lot} 的整数倍`);
  };

  // 通用：触发次数/成交次数已由 normalizeTriggerParams 按模式强制（网格不限、其余单次）
  if (!Number.isInteger(valueOf('validDays')) || valueOf('validDays') < 0) {
    errors.push('有效期必须为 0 或正整数（交易日）');
  }

  if (draft.triggerMode === DOT_TRIGGER_MODE.GRID) {
    const stepType = String(p.stepType);
    if (!['price', 'pct', 'dayPct'].includes(stepType)) errors.push('涨跌类型无效');
    const minStep = tickOf(draft.securityType);
    const checkStep = (value: number, label: string) => {
      if (!(value > 0)) {
        errors.push(`${label}幅度必须大于 0`);
        return;
      }
      if (stepType === 'price') {
        if (value < minStep) errors.push(`${label}格距需 ≥ ${minStep} 元`);
      } else if (value < TRAINING_GRID_MIN_STEP_PCT || value > TRAINING_GRID_MAX_STEP_PCT) {
        errors.push(`${label}幅度需在 ${TRAINING_GRID_MIN_STEP_PCT}–${TRAINING_GRID_MAX_STEP_PCT}% 之间`);
      }
    };
    checkStep(valueOf('riseStepValue'), '股价每涨');
    checkStep(valueOf('fallStepValue'), '股价每跌');
    const basePrice = valueOf('basePrice');
    const lower = valueOf('lower');
    const upper = valueOf('upper');
    if (!(basePrice > 0)) errors.push('基准价必须大于 0');
    if (!(lower > 0) || !(upper > 0) || !(lower < basePrice && basePrice < upper)) {
      errors.push('需满足：下边界 < 基准价 < 上边界');
    }
    checkQty(valueOf('buyQty'), '买入数量');
    checkQty(valueOf('sellQty'), '卖出数量');
    if (!['trigger', 'close'].includes(String(p.buyPriceType))) errors.push('买入委托价方式无效');
    if (!['trigger', 'close'].includes(String(p.sellPriceType))) errors.push('卖出委托价方式无效');
    return;
  }

  if (draft.triggerMode === DOT_TRIGGER_MODE.TP_SL) {
    const basePrice = valueOf('basePrice');
    const tpMode = String(p.tpMode);
    const slMode = String(p.slMode);
    const tpPct = valueOf('tpPct');
    const slPct = valueOf('slPct');
    const tpPrice = valueOf('tpPrice');
    const slPrice = valueOf('slPrice');
    if (!(basePrice > 0)) errors.push('基准价必须大于 0');
    if (!['pct', 'price'].includes(tpMode)) errors.push('止盈方式无效（涨幅%/价格）');
    if (!['pct', 'price'].includes(slMode)) errors.push('止损方式无效（跌幅%/价格）');
    if (tpPct < 0 || slPct < 0) errors.push('止盈与止损比例不能为负');
    if (tpPct > TRAINING_TP_PCT_MAX || slPct > TRAINING_TP_PCT_MAX) {
      errors.push(`止盈/止损比例不能超过 ${TRAINING_TP_PCT_MAX}%`);
    }
    // 止盈/止损各自按所选方式判断是否已配置：价格模式看价格，百分比模式看幅度
    const tpConfigured = tpMode === 'price' ? tpPrice > 0 : tpPct > 0;
    const slConfigured = slMode === 'price' ? slPrice > 0 : slPct > 0;
    if (!tpConfigured && !slConfigured) errors.push('止盈与止损需至少设置一个（幅度或价格）');
    if (p.tpTrailing === true) {
      if (!(tpPct > 0)) errors.push('开启回落卖出时止盈幅度必须大于 0');
      const trailing = valueOf('tpTrailingPct');
      if (trailing < TRAINING_PULLBACK_MIN_PCT || trailing > TRAINING_PULLBACK_MAX_PCT) {
        errors.push(`回落幅度需在 ${TRAINING_PULLBACK_MIN_PCT}–${TRAINING_PULLBACK_MAX_PCT}% 之间`);
      }
    }
    const orderPriceType = String(p.orderPriceType);
    if (!['trigger', 'custom'].includes(orderPriceType)) errors.push('委托价方式无效（触发价委托/自定义）');
    if (orderPriceType === 'custom' && (!(valueOf('tpOrderPrice') > 0) || !(valueOf('slOrderPrice') > 0))) {
      errors.push('自定义委托价时止盈与止损委托价都必须大于 0');
    }
    return;
  }

  if (draft.triggerMode === DOT_TRIGGER_MODE.DIP_BUY || draft.triggerMode === DOT_TRIGGER_MODE.PULLBACK_SELL) {
    const isDip = draft.triggerMode === DOT_TRIGGER_MODE.DIP_BUY;
    if (!(valueOf('monitorPrice') > 0)) errors.push('监控价必须大于 0');
    const pctValue = valueOf(isDip ? 'bouncePct' : 'pullbackPct');
    const minPct = isDip ? TRAINING_BOUNCE_MIN_PCT : TRAINING_PULLBACK_MIN_PCT;
    const maxPct = isDip ? TRAINING_BOUNCE_MAX_PCT : TRAINING_PULLBACK_MAX_PCT;
    if (pctValue < minPct || pctValue > maxPct) {
      errors.push(`${isDip ? '反弹' : '回落'}幅度需在 ${minPct}–${maxPct}% 之间`);
    }
    if (!['trigger', 'close'].includes(String(p.priceMode))) errors.push('委托价方式无效（触发价/收盘价）');
    return;
  }

  // 上涨卖出
  const riseType = String(p.riseType);
  if (!['price', 'gain'].includes(riseType)) errors.push('上涨卖出触发方式无效（指定目标价/较成本上涨）');
  if (!['high', 'close'].includes(String(p.basis))) errors.push('判定基准无效（最高价触及/收盘确认）');
  if (riseType === 'price') {
    if (!(valueOf('targetPrice') > 0)) errors.push('目标价必须大于 0');
  } else if (!(valueOf('gainPct') > 0)) {
    errors.push('涨幅比例必须大于 0');
  }
}

/**
 * 规范化输入（去空格、数字化、时间统一、默认值）
 * 不做业务判断，仅把「用户输入」变成可比较的结构；缺失项保留 null。
 */
export function normalizeDoTDraft(input: unknown): NormalizedDoTDraft {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const stockCode = toTrimmed(raw.stockCode);
  const securityType = normalizeSecurityType(raw.securityType, stockCode);
  const openPrice = toNumberOrNull(raw.openPrice);
  // 首腿只登记日期：无论调用方传日期还是完整时刻，统一归到当天 00:00:00
  const rawOpenTime = normalizeDateTime(raw.openTime) ?? normalizeDateTime(raw.filledAt);
  const openTime = rawOpenTime ? `${rawOpenTime.slice(0, 10)} 00:00:00` : null;
  const triggerMode = normalizeTriggerMode(raw.triggerMode);
  const triggerParams = normalizeTriggerParams(triggerMode, mergeTriggerParams(triggerMode, raw));
  // 网格/止盈止损的基准价未填时用首腿价兜底，减少必填项；仍无效由校验报错
  if (
    triggerParams
    && (triggerMode === DOT_TRIGGER_MODE.GRID || triggerMode === DOT_TRIGGER_MODE.TP_SL)
    && !(Number(triggerParams.basePrice) > 0)
    && openPrice !== null
  ) {
    triggerParams.basePrice = openPrice;
  }
  return {
    direction: normalizeDirection(raw.direction),
    stockCode,
    stockName: toTrimmed(raw.stockName),
    securityType,
    openPrice,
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
    triggerMode,
    triggerParams,
    triggerMonitorPrice: toNumberOrNull(raw.triggerMonitorPrice),
    triggerPct: normalizeTriggerPct(raw.triggerPct),
    triggerTargetPrice: toNumberOrNull(raw.triggerTargetPrice),
    trainingOrderId: normalizePositiveInt(raw.trainingOrderId),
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
    errors.push('请填写成交价');
  } else if (draft.openPrice <= 0) {
    errors.push('成交价必须大于 0');
  } else if (draft.stockCode) {
    const tick = tickOf(draft.securityType);
    const steps = draft.openPrice / tick;
    if (Math.abs(steps - Math.round(steps)) > 1e-6) {
      errors.push('成交价不符合最小价位（股票 0.01 元、ETF/可转债 0.001 元）');
    }
  }

  if (draft.openQty === null) {
    errors.push('请填写数量');
  } else if (!Number.isInteger(draft.openQty) || draft.openQty <= 0) {
    errors.push('数量必须为正整数');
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

  // 条件单参数（与股感训练同口径，仅结构/取值校验）
  validateTriggerParams(draft, errors);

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
