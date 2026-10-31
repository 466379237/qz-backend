import {
  DOT_DIRECTION,
  DOT_STATUS,
  closeSideOf,
  openSideOf,
  tickOf,
} from '../../../../constants/doTParams.js';
import type {
  DoTDirection,
  DoTFeeParams,
  DoTSecurityType,
  DoTSide,
  DoTStatus,
} from '../../../../constants/doTParams.js';

/**
 * 日内做T 算价内核（纯函数，无 IO）
 *
 * 口径（两方向对称，见方案 5.2–5.6）：
 *   反T（SELL_FIRST）：openCash = 卖出净额；求 P2 使 P2×Q + 买入费用 = openCash − G；向下取整
 *   正T（BUY_FIRST）：openCash = −买入成本；求 P2 使 P2×Q − 卖出费用 = 成本 + G；向上取整
 *
 * 为什么不用二分法当主路径：佣金有最低 5 元，费用函数分段；
 * 先用「比例段/最低佣金段」两个闭式解候选，再用真实费用函数回代校验，
 * 不满足时按 1 个 tick 反向修正（最多 3 次）；极端异常才用二分兜底。
 */

/** 单边费用明细（元，均为 2 位小数） */
export interface DoTFeeBreakdown {
  commission: number;
  stamp: number;
  transfer: number;
  other: number;
  total: number;
}

/** 首腿现金流结果 */
export interface DoTOpenLegResult {
  /** 首腿成交额（2 位） */
  openAmount: number;
  /** 首腿买卖方向 */
  openSide: DoTSide;
  fee: DoTFeeBreakdown;
  /** 首腿现金流：反T=+净额；正T=−成本（含费用） */
  openCash: number;
}

/** 反向成交价求解结果 */
export interface DoTClosePriceResult {
  /** 已按 tick 取整的反向成交价 */
  price: number;
  /** 求解目标现金流（反T: 净额−G；正T: 成本+G） */
  required: number;
  /** 按真实费用函数回代后的安全余量（≥0 才满足） */
  margin: number;
}

/** 首腿输入 */
export interface DoTOpenLegInput {
  direction: DoTDirection;
  openPrice: number;
  openQty: number;
  securityType: DoTSecurityType;
  params: DoTFeeParams;
  /**
   * 手工覆盖的首腿费用（元）。
   * 为什么需要：用户可从券商成交单直接照抄费用，此时不能再按费率重算，
   * 否则账面不亏价与真实成交费用不一致。金额均按 2 位小数，缺省项按 0 计。
   */
  openFeeOverride?: {
    commission?: number;
    stamp?: number;
    transfer?: number;
    other?: number;
  };
}

/** 第二腿一笔成交（结算用） */
export interface DoTFillInput {
  price: number;
  qty: number;
  filledAt?: Date | string | null;
}

/** 结算结果 */
export interface DoTSettlementResult extends DoTOpenLegResult {
  closeQty: number;
  closeAmount: number;
  closeFee: number;
  /** 第二腿现金流（反T=−买入支出；正T=+卖出净额） */
  closeCash: number;
  /** 第二腿加权均价（无成交时为 null） */
  closeAvgPrice: number | null;
  /** 本轮净收益 = openCash + closeCash */
  netProfit: number;
  /** 净收益率（占首腿成交额，4 位小数） */
  profitRate: number;
  /** 成本摊薄额（元/股，4 位小数；净收益/首腿前持仓数量） */
  costDilution: number;
  /** 累计第二腿数量决定的状态（OPEN/PARTIAL/FILLED） */
  status: DoTStatus;
  /** 最近一次第二腿成交时间 */
  closeTime: Date | null;
}

const EPS = 1e-9;

/**
 * 四舍五入到指定小数位（half-up，避免二进制浮点误差把 12.525 舍成 12.52）。
 * 为什么先 toFixed(6)：12.525×100 在 JS 里是 1252.4999999999998，直接 Math.round 会少 1 分钱。
 */
export function roundTo(value: number, digits = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(Number((value * factor).toFixed(6))) / factor;
}

/** 金额统一 2 位小数 */
export function roundMoney(value: number): number {
  return roundTo(value, 2);
}

/** 价格统一 3 位小数 */
export function roundPrice(value: number): number {
  return roundTo(value, 3);
}

/**
 * 按 tick 取整（券商最小价位）
 * mode=down：反T 用（买入价越低越安全）；mode=up：正T 用（卖出价越高越安全）
 */
export function roundToTick(price: number, tick: number, mode: 'down' | 'up'): number {
  if (!Number.isFinite(price) || tick <= 0) return 0;
  const steps = price / tick;
  // 容差避免 10.0100/0.01 = 1000.9999999 被误判为需要多进一格
  const step = mode === 'down' ? Math.floor(steps + EPS) : Math.ceil(steps - EPS);
  return roundPrice(step * tick);
}

/**
 * 单边费用（佣金 + 印花税 + 过户费 + 其它）
 * - 佣金：max(成交额×佣金率, 最低佣金)
 * - 印花税：仅卖出且 STOCK
 * - 过户费：仅 STOCK（双边）
 * - 其它：按成交额比例（默认 0）
 */
export function calcFee(
  amount: number,
  side: DoTSide,
  securityType: DoTSecurityType,
  params: DoTFeeParams,
): DoTFeeBreakdown {
  const isStock = securityType === 'STOCK';
  const commission = roundMoney(Math.max(amount * params.commissionRate, params.minCommission));
  const stamp = roundMoney(isStock && side === 'SELL' ? amount * params.stampTaxRate : 0);
  const transfer = roundMoney(isStock ? amount * params.transferFeeRate : 0);
  const other = roundMoney(amount * params.otherFeeRate);
  return {
    commission,
    stamp,
    transfer,
    other,
    total: roundMoney(commission + stamp + transfer + other),
  };
}

/** 计算首腿成交额、费用与现金流 */
export function calcOpenLeg(input: DoTOpenLegInput): DoTOpenLegResult {
  const openAmount = roundMoney(input.openPrice * input.openQty);
  const openSide = openSideOf(input.direction);
  const fee = input.openFeeOverride
    ? {
        commission: roundMoney(input.openFeeOverride.commission ?? 0),
        stamp: roundMoney(input.openFeeOverride.stamp ?? 0),
        transfer: roundMoney(input.openFeeOverride.transfer ?? 0),
        other: roundMoney(input.openFeeOverride.other ?? 0),
        total: roundMoney(
          (input.openFeeOverride.commission ?? 0)
          + (input.openFeeOverride.stamp ?? 0)
          + (input.openFeeOverride.transfer ?? 0)
          + (input.openFeeOverride.other ?? 0),
        ),
      }
    : calcFee(openAmount, openSide, input.securityType, input.params);
  // 反T 卖出收现金；正T 买入付现金（负数）
  const openCash = input.direction === DOT_DIRECTION.SELL_FIRST
    ? roundMoney(openAmount - fee.total)
    : roundMoney(-(openAmount + fee.total));
  return { openAmount, openSide, fee, openCash };
}

/** 按给定价格用真实费用函数回代，返回安全余量（≥0 即满足目标） */
function evaluateCloseAt(
  price: number,
  input: DoTOpenLegInput,
  required: number,
): DoTClosePriceResult {
  const closeSide = closeSideOf(input.direction);
  const amount = roundMoney(price * input.openQty);
  const fee = calcFee(amount, closeSide, input.securityType, input.params);
  const margin = input.direction === DOT_DIRECTION.SELL_FIRST
    ? required - roundMoney(amount + fee.total)
    : roundMoney(amount - fee.total) - required;
  return { price, required, margin: roundMoney(margin) };
}

/** 是否满足（金额均为 2 位小数，比较必须严格；1e-6 仅吸收浮点误差） */
function isSatisfied(result: DoTClosePriceResult): boolean {
  return result.margin >= -1e-6;
}

/**
 * 求反向成交价（不亏价或目标价）
 * @param targetAmount 目标收益金额 G；不亏价传 0
 */
export function solveClosePrice(
  input: DoTOpenLegInput & { targetAmount: number },
): DoTClosePriceResult {
  const { direction, openQty, securityType, params } = input;
  const targetAmount = roundMoney(input.targetAmount);
  const open = calcOpenLeg(input);
  // 反T：卖出净额减去目标后，是回买可花的钱；正T：买入成本加上目标后，是回卖必须拿到的钱
  const required = direction === DOT_DIRECTION.SELL_FIRST
    ? roundMoney(open.openCash - targetAmount)
    : roundMoney(-open.openCash + targetAmount);

  const isSellFirst = direction === DOT_DIRECTION.SELL_FIRST;
  const tick = tickOf(securityType);
  const roundMode: 'down' | 'up' = isSellFirst ? 'down' : 'up';
  const qty = openQty;
  const cr = params.commissionRate;
  const sr = securityType === 'STOCK' && !isSellFirst ? params.stampTaxRate : 0;
  const tr = securityType === 'STOCK' ? params.transferFeeRate : 0;
  const or = params.otherFeeRate;

  // 闭式解候选：比例佣金段 / 最低佣金段（两方向分母不同，见方案 5.2）
  const ratioDenom = isSellFirst ? 1 + cr + tr + or : 1 - cr - sr - tr - or;
  const minDenom = isSellFirst ? 1 + tr + or : 1 - sr - tr - or;
  const ratioRaw = ratioDenom > 0 ? required / (qty * ratioDenom) : NaN;
  const minRaw = minDenom > 0
    ? (isSellFirst ? required - params.minCommission : required + params.minCommission) / (qty * minDenom)
    : NaN;

  const candidates = [ratioRaw, minRaw]
    .filter((n) => Number.isFinite(n) && n > 0)
    .map((n) => roundToTick(n, tick, roundMode))
    .filter((n) => n > 0);

  // 同一价格去重后按「反T 从高到低取第一个满足 / 正T 从低到高取第一个满足」
  const unique = [...new Set(candidates)].sort((a, b) => (isSellFirst ? b - a : a - b));
  for (const price of unique) {
    const evaluated = evaluateCloseAt(price, input, required);
    if (isSatisfied(evaluated)) return evaluated;
  }

  // 回代失败：按 1 个 tick 向安全方向修正，最多 3 次
  const base = isSellFirst ? Math.min(...unique) : Math.max(...unique);
  for (let i = 1; i <= 3 && Number.isFinite(base); i += 1) {
    const price = roundPrice(base + (isSellFirst ? -i * tick : i * tick));
    if (price <= 0) break;
    const evaluated = evaluateCloseAt(price, input, required);
    if (isSatisfied(evaluated)) return evaluated;
  }

  // 极端异常兜底：二分在 tick 网格上找边界（费用函数单调，必收敛）
  return solveByTickGrid(input, required, tick, isSellFirst);
}

/**
 * tick 网格二分兜底
 * 反T：满足条件的最大价格（价格越低支出越小）；正T：满足条件的最小价格（价格越高净额越大）
 */
function solveByTickGrid(
  input: DoTOpenLegInput,
  required: number,
  tick: number,
  isSellFirst: boolean,
): DoTClosePriceResult {
  const maxSteps = Math.max(1, Math.ceil((input.openPrice * 3 + 1) / tick));
  const priceAt = (steps: number) => roundPrice(steps * tick);
  const predicate = (steps: number) => isSatisfied(evaluateCloseAt(priceAt(steps), input, required));

  if (isSellFirst) {
    if (!predicate(1)) {
      // 连最低一格都亏，说明目标现金流为负（目标金额过大），只能给最低价并标负余量
      return evaluateCloseAt(roundPrice(tick), input, required);
    }
    let left = 1;
    let right = maxSteps;
    while (left < right) {
      const mid = Math.ceil((left + right) / 2);
      if (predicate(mid)) left = mid;
      else right = mid - 1;
    }
    return evaluateCloseAt(priceAt(left), input, required);
  }

  if (!predicate(maxSteps)) {
    return evaluateCloseAt(priceAt(maxSteps), input, required);
  }
  let left = 1;
  let right = maxSteps;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (predicate(mid)) right = mid;
    else left = mid + 1;
  }
  return evaluateCloseAt(priceAt(left), input, required);
}

/** 不亏反向成交价（G=0） */
export function solveBreakevenClosePrice(input: DoTOpenLegInput): DoTClosePriceResult {
  return solveClosePrice({ ...input, targetAmount: 0 });
}

/** 目标收益金额解析结果 */
export interface DoTTargetAmountResult {
  /** 实际使用的目标金额（已按「不低于双边费用」抬升） */
  targetAmount: number;
  /** 用户原始目标金额（2 位） */
  rawTargetAmount: number;
  /** 是否因低于双边费用被自动抬升 */
  autoRaised: boolean;
}

/**
 * 解析目标金额 G
 * - RATE：首腿成交额 × 目标收益率；AMOUNT：固定金额
 * - 若 G 小于双边费用（首腿费用 + 按不亏价成交的第二腿费用），自动抬到双边费用，
 *   避免出现「反T 目标价高于不亏价 / 正T 目标价低于不亏价」的逻辑倒挂。
 */
export function resolveTargetAmount(
  input: DoTOpenLegInput & {
    targetMode: 'RATE' | 'AMOUNT';
    targetRate?: number | null;
    targetAmount?: number | null;
  },
): DoTTargetAmountResult {
  const open = calcOpenLeg(input);
  const raw = input.targetMode === 'AMOUNT'
    ? Number(input.targetAmount ?? 0)
    : open.openAmount * Number(input.targetRate ?? 0);
  const rawTargetAmount = roundMoney(raw);

  const breakeven = solveBreakevenClosePrice(input);
  const closeSide = closeSideOf(input.direction);
  const closeFee = calcFee(
    roundMoney(breakeven.price * input.openQty),
    closeSide,
    input.securityType,
    input.params,
  );
  const feeFloor = roundMoney(open.fee.total + closeFee.total);
  const targetAmount = Math.max(rawTargetAmount, feeFloor);
  return {
    targetAmount,
    rawTargetAmount,
    autoRaised: targetAmount > rawTargetAmount,
  };
}

/** 目标收益反向成交价（返回目标金额解析结果，便于前端提示「已抬至覆盖费用」） */
export function solveTargetClosePrice(
  input: DoTOpenLegInput & {
    targetMode: 'RATE' | 'AMOUNT';
    targetRate?: number | null;
    targetAmount?: number | null;
  },
): DoTClosePriceResult & DoTTargetAmountResult {
  const target = resolveTargetAmount(input);
  const result = solveClosePrice({ ...input, targetAmount: target.targetAmount });
  return { ...result, ...target };
}

/** 将成交时间统一成 Date（非法/缺失返回 null） */
function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * 结算：根据首腿与第二腿成交计算本轮净收益、净收益率、成本摊薄与状态
 * - 本轮净收益 = openCash + closeCash（两方向同公式，衡量这次高抛低吸赚了多少现金）
 * - 摊薄额 = netProfit / 首腿前持仓数量（总成本法口径）
 */
export function calcSettlement(
  input: DoTOpenLegInput & { closes: DoTFillInput[]; holdingQtyAtOpen: number },
): DoTSettlementResult {
  const open = calcOpenLeg(input);
  const closeSide = closeSideOf(input.direction);
  const isSellFirst = input.direction === DOT_DIRECTION.SELL_FIRST;

  let closeQty = 0;
  let closeAmount = 0;
  let closeFee = 0;
  let closeCash = 0;
  let closeTime: Date | null = null;

  for (const fill of input.closes) {
    const qty = Number(fill.qty);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const amount = roundMoney(Number(fill.price) * qty);
    const fee = calcFee(amount, closeSide, input.securityType, input.params);
    closeQty += qty;
    closeAmount += amount;
    closeFee += fee.total;
    // 反T 第二腿是买入（付现金）；正T 第二腿是卖出（收现金）
    closeCash += isSellFirst ? -(amount + fee.total) : amount - fee.total;
    const filledAt = toDate(fill.filledAt);
    if (filledAt && (!closeTime || filledAt > closeTime)) closeTime = filledAt;
  }

  closeAmount = roundMoney(closeAmount);
  closeFee = roundMoney(closeFee);
  closeCash = roundMoney(closeCash);
  // 部分成交时只按「已匹配数量」分摊首腿现金流，否则 1000 股卖了 500 股回补会被算成暴赚；
  // 全部成交（closeQty = openQty）时比例=1，结果与方案 5.6 的 openCash + closeCash 完全一致。
  const matchedRatio = input.openQty > 0 ? Math.min(1, closeQty / input.openQty) : 0;
  const matchedOpenAmount = roundMoney(open.openAmount * matchedRatio);
  const netProfit = roundMoney(open.openCash * matchedRatio + closeCash);
  const profitRate = matchedOpenAmount > 0 ? roundTo(netProfit / matchedOpenAmount, 4) : 0;
  const holdingQty = Number(input.holdingQtyAtOpen);
  const costDilution = Number.isFinite(holdingQty) && holdingQty > 0
    ? roundTo(netProfit / holdingQty, 4)
    : 0;

  let status: DoTStatus = DOT_STATUS.OPEN;
  if (closeQty >= input.openQty) status = DOT_STATUS.FILLED;
  else if (closeQty > 0) status = DOT_STATUS.PARTIAL;

  return {
    ...open,
    closeQty,
    closeAmount,
    closeFee,
    closeCash,
    closeAvgPrice: closeQty > 0 ? roundPrice(closeAmount / closeQty) : null,
    netProfit,
    profitRate,
    costDilution,
    status,
    closeTime,
  };
}
