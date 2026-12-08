import { calcBoll, calcMacd } from '../utils/techIndicators.js';

/**
 * 三号战法 v9 信号引擎（纯函数）
 *
 * 移植自 docs/backtest-skill-demo/strategies/GRID_TREND_V9.mjs，只保留「给定 K 线和状态，输出今天该做什么」，
 * 回测引擎的撮合 / 资金 / 手续费不进项目。判定顺序与回测一致：
 *   1. 同步上一交易日成交（按实际持仓数量变化识别加仓 / 清仓）
 *   2. 时间成本（实盘默认 0）
 *   3. 趋势判定：MA3/MA8 偏离度 + 波动率分档 + 滞回
 *   4. 撤离警戒线：浮盈超过门槛后，利润从峰值回撤 40% → 全卖并休眠；同一门槛触发「锁定 80% 基数」
 *   4b. 止损：多指标确认下跌 + 收盘跌破 MA20 → 全卖并休眠
 *   5. 休眠：趋势上涨 + 站上 MA8 + MA3 上行 → 重建底仓
 *   6. 网格：较基准价涨 2.2%/3% 卖一份、跌 2%/3% 买一份；多指标确认下跌时暂停买入
 *
 * 与回测的差异只有一处是刻意的：信号里的 want / oldBase / newBase 是给实盘用的「这笔信号是什么、成交后基准价该变成多少」，
 * 回测侧由调用方按原战法的 size() 语义消费。MACD / BOLL 直接用项目自己的 calcMacd / calcBoll，与回测 v7+ 逐日核对过一致。
 *
 * 对拍脚本：docs/backtest-skill-demo/verify/verify-v9-port.mts
 */

export type V9Trend = 'UP' | 'DOWN' | 'NEUTRAL';
export type V9Action = 'BUY' | 'SELL' | 'HOLD';
/** 信号性质：ALL=全部卖出（撤离 / 止损）；ENTRY=休眠结束重建底仓；GRID=网格一买 / 一卖 */
export type V9Want = 'ALL' | 'ENTRY' | 'GRID' | null;

export interface V9Bar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  amount?: number;
}

export interface V9Params {
  fast: number;
  slow: number;
  volWindow: number;
  volAnnual: number;
  volLow: number;
  volMid: number;
  bufferLow: number;
  bufferMid: number;
  bufferHigh: number;
  exitRatio: number;
  up: number;
  down: number;
  upTrend: number;
  downTrend: number;
  buyMin: number;
  buyMax: number;
  buyTarget: number;
  sellDivisor: number;
  /** 初始建仓金额：决定每次网格卖出股数（建仓量 ÷ sellDivisor）和休眠后再入场的买入量 */
  initialStockValue: number;
  /** 盈利门槛比例（与持仓成本相乘） */
  armProfitPct: number;
  /** 盈利门槛金额下限 */
  armProfitMin: number;
  /** 'all' = 金额和比例都要超过，取较大者；'any' = 任一超过，取较小者 */
  armMatch: 'all' | 'any';
  /** 利润回落到峰值的该比例即撤离（0.6 = 回撤 40%） */
  guardRatio: number;
  /** 持仓每日时间成本率（回测 0.0005，实盘 0） */
  carryRate: number;
  entryAboveMa8: boolean;
  entryMa3Rising: boolean;
  stopMode: 'ma' | 'grid' | 'off';
  stopLoss: number;
  stopMaLen: number;
  confirmMa: boolean;
  confirmMacd: boolean;
  confirmBoll: boolean;
  confirmMode: 'all' | 'any';
  macdFast: number;
  macdSlow: number;
  macdSignal: number;
  bollLen: number;
  bollK: number;
  pauseBuyOnDown: boolean;
  strictBuy: boolean;
  /** 盈利锁仓比例：浮盈首次超过门槛时把当时持仓的该比例锁为基数，网格不再卖出；0 = 关闭 */
  lockBaseRatio: number;
  /**
   * 持仓市值上限（元）。0 = 不限制。
   * 项目侧没有“账户可用现金”，所以用市值上限代替回测里的现金校验：
   * 买入后持仓市值会超过该上限时不发买入信号，避免在下跌途中无限加仓。
   */
  maxPositionValue: number;
}

/** 回测 GRID_TREND_V9 的默认参数（逐项对应 createStrategy 的默认值） */
export const V9_BACKTEST_PARAMS: V9Params = {
  fast: 3,
  slow: 8,
  volWindow: 20,
  volAnnual: 252,
  volLow: 0.25,
  volMid: 0.4,
  bufferLow: 0.016,
  bufferMid: 0.03,
  bufferHigh: 0.05,
  exitRatio: 0.5,
  up: 0.022,
  down: 0.02,
  upTrend: 0.03,
  downTrend: 0.03,
  buyMin: 5000,
  buyMax: 6000,
  buyTarget: 5500,
  sellDivisor: 4,
  initialStockValue: 10000,
  armProfitPct: 0.03,
  armProfitMin: 500,
  armMatch: 'all',
  guardRatio: 0.6,
  carryRate: 0.0005,
  entryAboveMa8: true,
  entryMa3Rising: true,
  stopMode: 'ma',
  stopLoss: 0.10,
  stopMaLen: 20,
  confirmMa: true,
  confirmMacd: true,
  confirmBoll: true,
  confirmMode: 'all',
  macdFast: 12,
  macdSlow: 26,
  macdSignal: 9,
  bollLen: 20,
  bollK: 2,
  pauseBuyOnDown: true,
  strictBuy: false,
  lockBaseRatio: 0.8,
  maxPositionValue: 0,
};

/** 实盘默认参数：与回测一致，只把时间成本设为 0（回测假设，不是真实费用） */
export const V9_DEFAULT_PARAMS: V9Params = { ...V9_BACKTEST_PARAMS, carryRate: 0 };

const NUM_KEYS: Array<keyof V9Params> = [
  'fast', 'slow', 'volWindow', 'volAnnual', 'volLow', 'volMid', 'bufferLow', 'bufferMid', 'bufferHigh', 'exitRatio',
  'up', 'down', 'upTrend', 'downTrend', 'buyMin', 'buyMax', 'buyTarget', 'sellDivisor', 'initialStockValue',
  'armProfitPct', 'armProfitMin', 'guardRatio', 'carryRate', 'stopLoss', 'stopMaLen',
  'macdFast', 'macdSlow', 'macdSignal', 'bollLen', 'bollK', 'lockBaseRatio', 'maxPositionValue',
];
const BOOL_KEYS: Array<keyof V9Params> = ['entryAboveMa8', 'entryMa3Rising', 'confirmMa', 'confirmMacd', 'confirmBoll', 'pauseBuyOnDown', 'strictBuy'];

/** 数值参数的合理区间：越界的值一律忽略并回退默认值，避免把 0 周期、999% 这类数写进状态 */
const NUM_LIMITS: Partial<Record<keyof V9Params, [number, number]>> = {
  fast: [1, 60], slow: [1, 120], volWindow: [2, 120], volAnnual: [1, 1000],
  volLow: [0, 5], volMid: [0, 5], bufferLow: [0, 0.5], bufferMid: [0, 0.5], bufferHigh: [0, 0.5], exitRatio: [0, 1],
  up: [0.001, 0.5], down: [0.001, 0.5], upTrend: [0.001, 0.5], downTrend: [0.001, 0.5],
  buyMin: [0, 1e7], buyMax: [0, 1e7], buyTarget: [0, 1e7], sellDivisor: [1, 100], initialStockValue: [100, 1e8],
  armProfitPct: [0, 1], armProfitMin: [0, 1e8], guardRatio: [0, 1], carryRate: [0, 0.01], stopLoss: [0, 1], stopMaLen: [1, 250],
  macdFast: [1, 120], macdSlow: [1, 250], macdSignal: [1, 120], bollLen: [1, 250], bollK: [0, 10], lockBaseRatio: [0, 1],
};

/**
 * 合并覆盖项：只接受已知键，数值必须是有限数且落在合理区间内，枚举只接受合法值。
 * 任何不合法的键直接忽略（不抛错），避免把 NaN / 越界值写进状态。
 * 注意：本函数认识全部参数，是给对拍脚本用的；接口层只应放行 V9_USER_PARAM_KEYS 里的键。
 */
export function resolveV9Params(override?: Record<string, unknown> | null): V9Params {
  const p: V9Params = { ...V9_DEFAULT_PARAMS };
  if (!override || typeof override !== 'object') return p;
  for (const k of NUM_KEYS) {
    const v = override[k];
    const [lo, hi] = NUM_LIMITS[k] ?? [0, Number.MAX_SAFE_INTEGER];
    if (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi) (p as any)[k] = v;
  }
  for (const k of BOOL_KEYS) {
    const v = override[k];
    if (typeof v === 'boolean') (p as any)[k] = v;
  }
  if (override.armMatch === 'all' || override.armMatch === 'any') p.armMatch = override.armMatch;
  if (override.confirmMode === 'all' || override.confirmMode === 'any') p.confirmMode = override.confirmMode;
  if (override.stopMode === 'ma' || override.stopMode === 'grid' || override.stopMode === 'off') p.stopMode = override.stopMode;
  // 保护：周期类参数为 0 会让所有均线算不出来
  if (!(p.fast >= 1)) p.fast = V9_DEFAULT_PARAMS.fast;
  if (!(p.slow >= 1)) p.slow = V9_DEFAULT_PARAMS.slow;
  if (!(p.sellDivisor >= 1)) p.sellDivisor = V9_DEFAULT_PARAMS.sellDivisor;
  if (!(p.stopMaLen >= 1)) p.stopMaLen = V9_DEFAULT_PARAMS.stopMaLen;
  if (!(p.bollLen >= 1)) p.bollLen = V9_DEFAULT_PARAMS.bollLen;
  if (!(p.initialStockValue > 0)) p.initialStockValue = V9_DEFAULT_PARAMS.initialStockValue;
  return p;
}

/** 可跨日落库的策略状态（全部是 JSON 安全的标量） */
export interface V9State {
  /** 网格基准价 */
  basePrice: number | null;
  /** 每次网格卖出股数 */
  sellUnit: number;
  /** 有效成本（含时间成本） */
  effCost: number;
  /** 状态内连续持有天数 */
  carryDays: number;
  timeCostTotal: number;
  /** 上一交易日的持仓数量（用于识别当日成交） */
  prevPos: number | null;
  prevAvgCost: number;
  /** 持仓期间的浮盈峰值（元） */
  peakProfit: number;
  /** 撤离 / 止损后的休眠标记 */
  dormant: boolean;
  /** 盈利锁仓锁定的基数股数 */
  lockedQty: number;
  /** 最近一次网格卖出信号允许卖出的股数 */
  gridSellQty: number;
  trend: V9Trend;
  /** 上一步所用 K 线的收盘价与日期，用于识别前复权序列被整体重算 */
  prevClose: number | null;
  prevDate: string | null;
  /** 状态建立日期 */
  since: string | null;
  /**
   * 实盘专用：网格信号待确认。回测里信号必成交，实盘由人操作，
   * 所以网格信号发出后基准价先不动，次日持仓数量按信号方向变化才把基准价推进到触发价。
   */
  pending: {
    action: 'BUY' | 'SELL';
    triggerPrice: number;
    qty: number;
    oldBase: number;
    newBase: number;
    date: string;
  } | null;
}

export function createV9InitialState(price: number, position: number, avgCost: number, date: string | null, p: V9Params): V9State {
  return {
    basePrice: price,
    sellUnit: Math.max(LOT, roundQty(roundQty(p.initialStockValue / price) / p.sellDivisor)),
    effCost: position > 0 ? avgCost : 0,
    carryDays: 0,
    timeCostTotal: 0,
    prevPos: position,
    prevAvgCost: avgCost,
    peakProfit: 0,
    dormant: false,
    lockedQty: 0,
    gridSellQty: 0,
    trend: 'NEUTRAL',
    prevClose: null,
    prevDate: null,
    since: date,
    pending: null,
  };
}

export interface V9Context {
  /** 当日实际持仓数量 */
  position: number;
  /** 实际持仓成本价 */
  avgCost: number;
  /**
   * 账户可用现金（元）。仅回测对拍时传；项目侧没有账户资金概念，不传即跳过现金校验。
   */
  cash?: number;
  /** 成交方式：trigger_price = 触发价即成交价即新基准价（v6 起）；缺省按 trigger_price */
  execution?: 'trigger_price' | 'next_open';
  /**
   * 网格买入信号的参考价：
   *   'trigger'（缺省，实盘）= 触发价 基准价×(1−down)，作为建议挂单价；
   *   'close' = 不带触发价、按当日收盘价理解。回测原版 GRID_TREND_V9 的买入信号没有 triggerPrice，
   *             回测引擎按收盘价成交（卖出才按触发价），对拍时用这个口径才能逐笔复现。
   */
  gridBuyPrice?: 'trigger' | 'close';
}

export interface V9Signal {
  action: V9Action;
  reason: string;
  /**
   * 挂单价 / 成交价。
   *   网格信号：挂单价 = 成交价（trigger_price 口径）；
   *   撤离 / 止损（v11 起）：恒为 null，表示按当日收盘价成交——这两个信号要收盘后才能确认，
   *   按触发线价格成交是拿不到的（v10 及之前正是这么记的，回测里虚高 4%~5%）。
   */
  triggerPrice: number | null;
  /**
   * 触发线（展示用，不是成交价）。仅撤离 / 止损信号有值：撤离线或 MA20。
   * 它通常高于当日收盘价，卡片要标成“触发线”，不能当报价用。
   */
  triggerLine?: number | null;
  /**
   * 成交方式：'limit' = 按 triggerPrice 挂单成交（网格）；'close' = 按当日收盘价成交（撤离 / 止损）。
   */
  fillMode?: 'limit' | 'close';
  want: V9Want;
  /** 信号对应数量（股） */
  qty: number;
  /** 仅网格信号：信号前的基准价与成交后的新基准价 */
  oldBase: number | null;
  newBase: number | null;
}

export interface V9StepResult {
  state: V9State;
  signal: V9Signal;
  /** 当日全部中间值，供卡片展示与落库 */
  meta: Record<string, any>;
}

/** 一手 = 100 股（A 股竞价买入必须整手） */
export const LOT = 100;

/**
 * 向下取整手；凑不出一手返回 0。
 * v11 口径：取消旧的 100 → 10 → 1 三级阶梯（那会让 75 股变成 70 股，实盘是废单）。
 * 返回 0 的语义是“这笔买不了 / 卖不了”，调用方必须当作 HOLD 处理。
 */
export function roundQty(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.floor(raw / LOT) * LOT);
}

/** 卖出挂单价向下取到分（保证触发条件满足时能成交） */
export const floorCent = (v: number): number => Math.floor(v * 100 + 1e-9) / 100;
/** 买入挂单价向上取到分 */
export const ceilCent = (v: number): number => Math.ceil(v * 100 - 1e-9) / 100;

function smaAt(closes: number[], i: number, length: number): number | null {
  if (i + 1 < length) return null;
  let sum = 0;
  for (let k = i - length + 1; k <= i; k++) sum += closes[k];
  return sum / length;
}

/** 最近 volWindow 个交易日收益的年化标准差（样本标准差 n-1） */
function volOf(closes: number[], i: number, p: V9Params): number | null {
  const n = Math.max(1, Math.floor(p.volWindow));
  if (i < n) return null;
  const rets: number[] = [];
  for (let k = i - n + 1; k <= i; k++) {
    const prev = closes[k - 1];
    if (!prev) return null;
    rets.push(closes[k] / prev - 1);
  }
  const mean = rets.reduce((s, r) => s + r, 0) / n;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (n - 1);
  return Math.sqrt(variance) * Math.sqrt(p.volAnnual);
}

function bufferOf(vol: number | null, p: V9Params): number {
  if (vol == null) return p.bufferLow;
  if (vol <= p.volLow) return p.bufferLow;
  if (vol <= p.volMid) return p.bufferMid;
  return p.bufferHigh;
}

/** 带滞回的趋势状态机：进得慢、出得快 */
function nextTrend(cur: V9Trend, dev: number, b: number, p: V9Params): V9Trend {
  if (cur === 'UP') {
    if (dev < -b) return 'DOWN';
    if (dev < b * p.exitRatio) return 'NEUTRAL';
    return 'UP';
  }
  if (cur === 'DOWN') {
    if (dev > b) return 'UP';
    if (dev > -b * p.exitRatio) return 'NEUTRAL';
    return 'DOWN';
  }
  if (dev > b) return 'UP';
  if (dev < -b) return 'DOWN';
  return 'NEUTRAL';
}

/**
 * 建仓 / 重建底仓的股数（v11 adaptive 口径）：按 initialStockValue 换算整手，
 * 不足一手按一手起步（股价高于 initialStockValue÷100 时也必须能建仓）。
 * 现金 / 持仓上限校验由调用方负责。
 */
export function initialQty(price: number, p: V9Params, availableCash?: number): number {
  if (!(price > 0) || !Number.isFinite(price)) return 0;
  const qty = Math.max(LOT, roundQty(p.initialStockValue / price));
  // 传入可用资金时做买得起校验（茅台这类高价股 1 手就超过本金，只能空仓）
  if (availableCash != null && Number.isFinite(availableCash) && qty * price > availableCash) return 0;
  return qty;
}

/**
 * 网格一份的买入股数（v11 adaptive 口径）：取最接近 buyTarget 的整手，至少 1 手。
 * 旧的 100/10/1 阶梯 + [buyMin, buyMax] 金额窗口已取消——它会让股价高于 buyMax÷100 的票永远买不了，
 * 也会算出 10 股、1 股这种废单。
 */
export function gridBuyQty(price: number, p: V9Params): number {
  if (!(price > 0) || !Number.isFinite(price)) return 0;
  const center = Math.round(p.buyTarget / price / LOT) * LOT;
  return Math.max(LOT, center);
}

const r2 = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : null);
const r4 = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(4)) : null);

/**
 * 推进一个交易日。
 * prev 为 null 时按「启用日」建立初始状态：基准价 = 当日收盘价、有效成本 = 实际成本、持仓数量原样带入。
 * 不修改传入的 prev（返回全新对象），调用方负责落库。
 */
export function stepV9(prev: V9State | null, bars: V9Bar[], i: number, ctx: V9Context, p: V9Params): V9StepResult {
  if (!Array.isArray(bars) || !Number.isInteger(i) || i < 0 || i >= bars.length || !bars[i]) {
    throw new Error('stepV9: K 线下标越界');
  }
  const close = Number(bars[i].close);
  if (!Number.isFinite(close) || close <= 0) throw new Error('stepV9: 当日收盘价无效');
  const position = Math.max(0, Math.floor(Number(ctx.position) || 0));
  const avgCost = Number(ctx.avgCost);
  if (position > 0 && (!Number.isFinite(avgCost) || avgCost <= 0)) {
    throw new Error('stepV9: 有持仓但缺少有效成本价');
  }
  const trigger = ctx.execution !== 'next_open';
  const barDate = String(bars[i].date || '').slice(0, 10);

  const s: V9State = prev
    ? { ...prev }
    : createV9InitialState(close, position, avgCost, barDate || null, p);
  const initialized = !prev;
  if (s.basePrice == null || !(s.basePrice > 0)) {
    const firstOpen = Number(bars[0]?.open);
    s.basePrice = firstOpen > 0 ? firstOpen : close;
  }
  if (!(s.sellUnit > 0)) {
    s.sellUnit = Math.max(LOT, roundQty(roundQty(p.initialStockValue / (s.basePrice as number)) / p.sellDivisor));
  }

  // 0. 复权校正：项目 K 线是前复权，除权后整段历史被重算，而状态里的基准价 / 成本是当时的真实价格。
  //    用「上一步收盘价 ÷ 序列里同一根 K 线现在的收盘价」得到缩放比例，把状态里的价格整体换算到新序列。
  let adjFactor = 1;
  if (prev && s.prevClose != null && s.prevClose > 0 && i > 0) {
    const nowPrevClose = Number(bars[i - 1].close);
    if (Number.isFinite(nowPrevClose) && nowPrevClose > 0) {
      adjFactor = nowPrevClose / s.prevClose;
      if (Math.abs(adjFactor - 1) > 1e-6) {
        if (s.basePrice != null) s.basePrice = s.basePrice * adjFactor;
        if (s.effCost > 0) s.effCost = s.effCost * adjFactor;
        s.peakProfit = s.peakProfit * adjFactor;
        s.timeCostTotal = s.timeCostTotal * adjFactor;
      } else {
        adjFactor = 1;
      }
    }
  }
  const adjusted = adjFactor !== 1;

  // 1. 同步上一交易日成交（按实际持仓数量变化识别）
  if (s.prevPos == null) {
    s.effCost = position > 0 ? avgCost : 0;
  } else if (position !== s.prevPos) {
    if (position > s.prevPos) {
      const added = position - s.prevPos;
      const fillPx = (avgCost * position - s.prevAvgCost * s.prevPos) / added;
      if (s.prevPos === 0) {
        s.effCost = fillPx;
        s.basePrice = fillPx;
        s.carryDays = 0;
        s.peakProfit = 0;
        s.dormant = false;
        s.lockedQty = 0;
      } else {
        s.effCost = (s.effCost * s.prevPos + fillPx * added) / position;
      }
    } else if (position === 0) {
      s.effCost = 0;
      s.carryDays = 0;
      s.peakProfit = 0;
      s.lockedQty = 0;
    } else {
      s.peakProfit = Math.max(0, (close - s.effCost) * position);
    }
  }
  s.prevPos = position;
  s.prevAvgCost = avgCost;

  // 2. 时间成本
  if (position > 0) {
    s.timeCostTotal += s.effCost * position * p.carryRate;
    s.effCost *= 1 + p.carryRate;
    s.carryDays += 1;
  }

  // 3. 趋势判定：波动分档 + 滞回
  const closes: number[] = [];
  for (let k = 0; k <= i; k++) closes.push(Number(bars[k].close));
  const ma3 = smaAt(closes, i, p.fast);
  const ma8 = smaAt(closes, i, p.slow);
  const vol = volOf(closes, i, p);
  const buffer = bufferOf(vol, p);
  let dev: number | null = null;
  if (ma3 != null && ma8) {
    dev = ma3 / ma8 - 1;
    s.trend = nextTrend(s.trend, dev, buffer, p);
  }
  const trend = s.trend;
  const up = trend === 'NEUTRAL' ? p.up : p.upTrend;
  const down = trend === 'NEUTRAL' ? p.down : p.downTrend;
  const trendLabel = trend === 'UP' ? '上涨' : trend === 'DOWN' ? '下跌' : '缓冲区';
  const volTier = vol == null ? 'low' : vol <= p.volLow ? 'low' : vol <= p.volMid ? 'mid' : 'high';

  // 多指标下跌确认：MA3<MA8、DIF<DEA、收盘跌破 BOLL 中轨
  const macd = calcMacd(bars.slice(0, i + 1), p.macdFast, p.macdSlow, p.macdSignal);
  const dif = macd.dif[i] ?? null;
  const dea = macd.dea[i] ?? null;
  const boll = calcBoll(bars.slice(0, i + 1), p.bollLen, p.bollK);
  const bollMid = boll.mid[i] ?? null;
  const flagMa = !p.confirmMa || (ma3 != null && ma8 != null && ma3 < ma8);
  const flagMacd = !p.confirmMacd || (dif != null && dea != null && dif < dea);
  const flagBoll = !p.confirmBoll || (bollMid != null && close < bollMid);
  const confirmed = p.confirmMode === 'any'
    ? (flagMa || flagMacd || flagBoll)
    : (flagMa && flagMacd && flagBoll);
  const maStop = smaAt(closes, i, p.stopMaLen);
  const ma3Prev = i >= p.fast ? smaAt(closes, i - 1, p.fast) : null;
  const aboveMa8 = !p.entryAboveMa8 || (ma8 != null && close > ma8);
  const ma3Up = !p.entryMa3Rising || (ma3 != null && ma3Prev != null && ma3 > ma3Prev);

  const gridRatio = close / (s.basePrice as number) - 1;
  const meta: Record<string, any> = {
    barDate,
    initialized,
    adjFactor: adjusted ? Number(adjFactor.toFixed(6)) : 1,
    close,
    position,
    avgCost: r4(position > 0 ? avgCost : null),
    trend,
    trendLabel,
    dev: r4(dev),
    buffer,
    vol: r4(vol),
    volTier,
    ma3: r4(ma3),
    ma8: r4(ma8),
    effCost: r4(s.effCost),
    carryDays: s.carryDays,
    timeCost: r2(s.timeCostTotal),
    peakProfit: r2(s.peakProfit),
    basePrice: r4(s.basePrice),
    gridRatio: r4(gridRatio),
    gridStepUp: up,
    gridStepDown: Math.abs(down),
    maStop: r4(maStop),
    smaStop: r4(maStop),
    dif: r4(dif),
    dea: r4(dea),
    bollMid: r4(bollMid),
    flags: { ma: flagMa, macd: flagMacd, boll: flagBoll },
    confirmed,
    buyPaused: Boolean(p.pauseBuyOnDown && trend === 'DOWN' && confirmed),
    dormant: s.dormant,
    lockedQty: s.lockedQty,
    sellable: Math.max(0, position - s.lockedQty),
    sellUnit: s.sellUnit,
    pending: s.pending ? { ...s.pending } : null,
  };

  const hold = (reason = '', extra: Record<string, any> = {}): V9StepResult => ({
    state: s,
    signal: { action: 'HOLD', reason, triggerPrice: null, want: null, qty: 0, oldBase: null, newBase: null },
    meta: { ...meta, ...extra },
  });

  // 4. 撤离警戒线 + 盈利锁仓（共用门槛）
  if (position > 0) {
    const profit = (close - s.effCost) * position;
    if (profit > s.peakProfit) s.peakProfit = profit;
    const armAbs = avgCost * position * p.armProfitPct;
    const arm = p.armMatch === 'any' ? Math.min(p.armProfitMin, armAbs) : Math.max(p.armProfitMin, armAbs);
    if (p.lockBaseRatio > 0 && s.lockedQty === 0 && profit > arm && position > LOT) {
      // v11：基数按整手锁，且必须留一手可卖（position - LOT，而不是 position - 1）
      s.lockedQty = Math.min(Math.max(position - LOT, 0), roundQty(position * p.lockBaseRatio));
    }
    meta.lockedQty = s.lockedQty;
    meta.sellable = Math.max(0, position - s.lockedQty);
    meta.arm = r2(arm);
    meta.profit = r2(profit);
    meta.armed = s.peakProfit > arm;
    if (s.peakProfit > arm && profit < s.peakProfit * p.guardRatio) {
      s.dormant = true;
      s.pending = null;
      meta.dormant = true;
      const triggerLine = floorCent(s.effCost + (p.guardRatio * s.peakProfit) / position);
      return {
        state: s,
        signal: {
          // v11：撤离信号收盘后才能确认，成交价 = 当日收盘价；triggerLine 仅用于展示
          action: 'SELL', want: 'ALL', qty: position, triggerPrice: null, triggerLine, fillMode: 'close',
          reason: `撤离警戒线：盈利${profit.toFixed(0)}元低于峰值${s.peakProfit.toFixed(0)}元的${(p.guardRatio * 100).toFixed(0)}%`,
          oldBase: null, newBase: null,
        },
        meta,
      };
    }
  }

  // 4b. 止损：多指标确认下跌 + 跌破均线
  if (p.stopMode !== 'off' && position > 0 && trend === 'DOWN' && confirmed) {
    const belowMa = maStop != null && close < maStop;
    const gridHit = p.stopMode === 'grid' && gridRatio <= -p.stopLoss;
    if ((p.stopMode === 'ma' && belowMa) || gridHit) {
      s.dormant = true;
      s.pending = null;
      meta.dormant = true;
      const label = p.stopMode === 'ma'
        ? `收盘${close.toFixed(2)}跌破MA${p.stopMaLen}(${(maStop as number).toFixed(2)})`
        : `股价较基准价下跌${(Math.abs(gridRatio) * 100).toFixed(1)}%（阈值${(p.stopLoss * 100).toFixed(0)}%）`;
      const cf = `[MA${flagMa ? '跌' : '涨'} MACD${flagMacd ? '空' : '多'} BOLL${flagBoll ? '破中轨' : '中轨上'}]`;
      const triggerLine = p.stopMode === 'ma'
        ? floorCent(maStop as number)
        : floorCent((s.basePrice as number) * (1 - p.stopLoss));
      return {
        state: s,
        signal: {
          // v11：止损信号收盘后才成立，成交价 = 当日收盘价；triggerLine 仅用于展示
          action: 'SELL', want: 'ALL', qty: position, triggerPrice: null, triggerLine, fillMode: 'close',
          reason: `止损：下跌趋势${cf}中${label}，全部卖出`,
          oldBase: null, newBase: null,
        },
        meta: { ...meta, ratio: r4(gridRatio) },
      };
    }
  }

  // 5. 休眠：需趋势上涨 + 站上 MA8 + MA3 上行
  if (position === 0 && s.dormant) {
    meta.entry = { trendUp: trend === 'UP', aboveMa8, ma3Up };
    if (trend === 'UP' && aboveMa8 && ma3Up) {
      // v11：重建底仓必须整手；不足一手按一手起步，买不起才不发信号
      const entryQty = initialQty(close, p);
      if (entryQty < LOT) {
        return hold(`休眠结束但现价 ${close.toFixed(2)} 无法建仓`, meta);
      }
      // 项目无“账户可用现金”，用持仓市值上限代替现金校验（0 = 不限制）
      if (p.maxPositionValue > 0 && entryQty * close > p.maxPositionValue) {
        return hold(`休眠结束但重建底仓市值 ${(entryQty * close).toFixed(0)} 元超过持仓上限 ${p.maxPositionValue} 元`, meta);
      }
      return {
        state: s,
        signal: {
          action: 'BUY', want: 'ENTRY', qty: entryQty, triggerPrice: ceilCent(close), fillMode: 'limit',
          reason: '休眠结束：趋势上涨且站上 MA8、MA3 上行，重建底仓',
          oldBase: null, newBase: null,
        },
        meta,
      };
    }
    return hold('休眠：等待趋势与均线条件同时满足');
  }

  // 6. 网格主体
  const ratio = close / (s.basePrice as number) - 1;
  const strictBuy = p.strictBuy === true;
  if (ratio >= up && position > 0) {
    // v11：先整手，再判“可卖份额不足一手”
    s.gridSellQty = roundQty(Math.min(s.sellUnit, position - s.lockedQty));
    meta.gridSellQty = s.gridSellQty;
    if (s.gridSellQty < LOT) {
      s.gridSellQty = 0;
      return hold(`上涨${(up * 100).toFixed(1)}%（${trendLabel}），基数${s.lockedQty}股已锁定，可卖份额不足一手`, { ratio: r4(ratio) });
    }
    const oldBase = s.basePrice as number;
    const triggerPrice = floorCent(oldBase * (1 + up));
    const newBase = trigger ? triggerPrice : close;
    s.basePrice = newBase;
    return {
      state: s,
      signal: {
        action: 'SELL', want: 'GRID', qty: s.gridSellQty, triggerPrice, fillMode: 'limit',
        reason: `上涨${(up * 100).toFixed(1)}%（${trendLabel}）`,
        oldBase: Number(oldBase.toFixed(4)), newBase: Number(newBase.toFixed(4)),
      },
      meta: { ...meta, ratio: r4(ratio), oldBase: r4(oldBase), newBase: r4(newBase) },
    };
  }
  const buyHit = (strictBuy || trigger) ? ratio <= -Math.abs(down) : ratio <= down;
  if (buyHit) {
    if (p.pauseBuyOnDown && trend === 'DOWN' && confirmed) {
      const names = [flagMa ? 'MA' : '', flagMacd ? 'MACD' : '', flagBoll ? 'BOLL' : ''].filter(Boolean).join('+');
      return hold(`下跌趋势${names}确认，暂停网格买入`, { ratio: r4(ratio) });
    }
    const oldBase = s.basePrice as number;
    const triggerPrice = ceilCent(oldBase * (1 - Math.abs(down)));
    const newBase = trigger ? triggerPrice : close;
    const buyRefPrice = ctx.gridBuyPrice === 'close' ? close : triggerPrice;
    const gridQty = gridBuyQty(buyRefPrice, p);
    // 现金校验：只有调用方明确传了 cash 才校验（回测对拍用；项目侧没有账户现金概念）
    if (ctx.cash != null && Number.isFinite(ctx.cash) && gridQty * buyRefPrice + 10 > ctx.cash) {
      return hold(`下跌${(Math.abs(down) * 100).toFixed(1)}%（${trendLabel}），现金 ${ctx.cash.toFixed(0)} 元不够买 ${gridQty} 股`, { ratio: r4(ratio) });
    }
    // 项目无“账户可用现金”，用持仓市值上限代替现金校验（0 = 不限制）
    if (p.maxPositionValue > 0 && (position + gridQty) * buyRefPrice > p.maxPositionValue) {
      return hold(`下跌${(Math.abs(down) * 100).toFixed(1)}%（${trendLabel}），买入后持仓市值将超过上限 ${p.maxPositionValue} 元`, { ratio: r4(ratio) });
    }
    s.basePrice = newBase;
    return {
      state: s,
      signal: {
        action: 'BUY', want: 'GRID', qty: gridQty,
        triggerPrice: ctx.gridBuyPrice === 'close' ? null : triggerPrice,
        fillMode: ctx.gridBuyPrice === 'close' ? 'close' : 'limit',
        reason: `下跌${(Math.abs(down) * 100).toFixed(1)}%（${trendLabel}）`,
        oldBase: Number(oldBase.toFixed(4)), newBase: Number(newBase.toFixed(4)),
      },
      meta: { ...meta, ratio: r4(ratio), oldBase: r4(oldBase), newBase: r4(newBase) },
    };
  }
  return hold('', { ratio: r4(ratio) });
}

/** 下一买 / 下一卖的挂单价与数量（按步进后的状态推算，不改变状态） */
export function planV9(state: V9State, meta: Record<string, any>, p: V9Params): Record<string, any> {
  const trend = state.trend;
  const up = trend === 'NEUTRAL' ? p.up : p.upTrend;
  const down = Math.abs(trend === 'NEUTRAL' ? p.down : p.downTrend);
  const base = state.basePrice as number;
  const position = Number(meta.position) || 0;
  // v11：挂单价取到分（卖向下、买向上），不再用三位小数
  const nextBuyPrice = ceilCent(base * (1 - down));
  const nextSellPrice = floorCent(base * (1 + up));
  const buyQty = gridBuyQty(nextBuyPrice, p);
  const sellQty = roundQty(Math.min(state.sellUnit, position - state.lockedQty));
  const arm = typeof meta.arm === 'number' ? meta.arm : null;
  return {
    nextBuy: {
      triggerPrice: nextBuyPrice,
      qty: buyQty,
      amount: r2(buyQty * nextBuyPrice),
      distancePct: r4(base > 0 ? nextBuyPrice / (Number(meta.close) || base) - 1 : null),
      paused: Boolean(meta.buyPaused),
    },
    nextSell: {
      triggerPrice: nextSellPrice,
      qty: sellQty,
      amount: r2(sellQty * nextSellPrice),
      distancePct: r4(base > 0 ? nextSellPrice / (Number(meta.close) || base) - 1 : null),
      lockedQty: state.lockedQty,
    },
    // 撤离线触发价：利润回落到峰值的 guardRatio 时的股价（两位小数）
    guard: position > 0 && state.peakProfit > 0 && arm != null && state.peakProfit > arm
      ? { armed: true, triggerPrice: floorCent(state.effCost + (p.guardRatio * state.peakProfit) / position) }
      : { armed: false, triggerPrice: null },
    stop: p.stopMode === 'ma'
      ? { mode: 'ma', maLen: p.stopMaLen, maPrice: meta.maStop ?? null, below: meta.maStop != null && Number(meta.close) < Number(meta.maStop) }
      : { mode: p.stopMode, maLen: null, maPrice: null, below: false },
    entry: position === 0 && state.dormant ? (meta.entry ?? null) : null,
  };
}
