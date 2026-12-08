// 战法测试规则：指标规则（逐日信号）+ 条件单规则（日内触发）
import { calcMa3Ma8, calcMacd, calcObv, calcRsi } from '../utils/techIndicators.js';

export interface TestBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type IndicatorRuleType =
  | 'direction_follow'
  | 'ma_cross'
  | 'macd_cross'
  | 'rsi_threshold'
  | 'obv_cross'
  | 'price_breakout';

export type ConditionRuleType = 'grid' | 'tp_sl' | 'pullback_sell' | 'dip_buy' | 'rise_sell';

export type TestRuleType = IndicatorRuleType | ConditionRuleType;

export const INDICATOR_RULE_TYPES: readonly IndicatorRuleType[] = [
  'direction_follow',
  'ma_cross',
  'macd_cross',
  'rsi_threshold',
  'obv_cross',
  'price_breakout',
];

export const CONDITION_RULE_TYPES: readonly ConditionRuleType[] = [
  'grid',
  'tp_sl',
  'pullback_sell',
  'dip_buy',
  'rise_sell',
];

export const RULE_LABELS: Record<TestRuleType, string> = {
  direction_follow: '内置方向信号',
  ma_cross: '均线交叉',
  macd_cross: 'MACD 交叉',
  rsi_threshold: 'RSI 阈值',
  obv_cross: 'OBV 交叉',
  price_breakout: '价格突破',
  grid: '网格条件单',
  tp_sl: '止盈止损',
  pullback_sell: '回落卖出',
  dip_buy: '反弹买入',
  rise_sell: '上涨卖出',
};

export interface IndicatorCache {
  ma3: Array<number | null>;
  ma8: Array<number | null>;
  macd: { dif: Array<number | null>; dea: Array<number | null>; macd: Array<number | null> };
  macdFast: { dif: Array<number | null>; dea: Array<number | null>; macd: Array<number | null> };
  obv: Array<number | null>;
  obvMa: Array<number | null>;
  rsi: Array<number | null>;
}

export interface RuleSignal {
  index: number;
  date: string;
  action: 'BUY' | 'SELL';
  reason: string;
  /** 条件单触发价；指标规则为空（次日开盘成交） */
  triggerPrice?: number;
}

export interface ConditionState {
  anchorPrice: number | null;
  peakPrice: number | null;
  executed: boolean;
}

export interface ConditionDecision {
  buyTrigger: number | null;
  sellTrigger: number | null;
  buyReason: string;
  sellReason: string;
  state: ConditionState;
}

function num(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function sma(values: Array<number | null>, period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0) return out;
  for (let i = period - 1; i < values.length; i += 1) {
    let sum = 0;
    let ok = true;
    for (let t = i - period + 1; t <= i; t += 1) {
      const v = values[t];
      if (v == null || !Number.isFinite(v)) {
        ok = false;
        break;
      }
      sum += v;
    }
    if (ok) out[i] = sum / period;
  }
  return out;
}

function crossUp(a: Array<number | null>, b: Array<number | null>, i: number): boolean {
  if (i <= 0) return false;
  return a[i - 1] != null && b[i - 1] != null && a[i] != null && b[i] != null && a[i - 1]! <= b[i - 1]! && a[i]! > b[i]!;
}

function crossDown(a: Array<number | null>, b: Array<number | null>, i: number): boolean {
  if (i <= 0) return false;
  return a[i - 1] != null && b[i - 1] != null && a[i] != null && b[i] != null && a[i - 1]! >= b[i - 1]! && a[i]! < b[i]!;
}

export function buildIndicatorCache(bars: TestBar[]): IndicatorCache {
  const { ma3, ma8 } = calcMa3Ma8(bars);
  const macd = calcMacd(bars);
  const macdFast = calcMacd(bars, 6, 13, 5);
  const { obv, obvMa } = calcObv(bars, 30);
  const rsi = calcRsi(bars, 14);
  return { ma3, ma8, macd, macdFast, obv, obvMa, rsi };
}

function directionAt(
  strategyKey: string,
  bars: TestBar[],
  cache: IndicatorCache,
  i: number,
  params: Record<string, any>,
): 'BULL' | 'BEAR' | 'NEUTRAL' {
  if (strategyKey === 'ma3ma8') {
    const a = cache.ma3[i];
    const b = cache.ma8[i];
    if (a == null || b == null) return 'NEUTRAL';
    return a > b ? 'BULL' : a < b ? 'BEAR' : 'NEUTRAL';
  }
  if (strategyKey === 'macd') {
    const d = cache.macd.dif[i];
    if (d == null) return 'NEUTRAL';
    return d > 0 ? 'BULL' : d < 0 ? 'BEAR' : 'NEUTRAL';
  }
  if (strategyKey === 'macdFast') {
    const d = cache.macdFast.dif[i];
    if (d == null) return 'NEUTRAL';
    return d > 0 ? 'BULL' : d < 0 ? 'BEAR' : 'NEUTRAL';
  }
  if (strategyKey === 'obv') {
    const o = cache.obv[i];
    const m = cache.obvMa[i];
    if (o == null || m == null) return 'NEUTRAL';
    return o > m ? 'BULL' : o < m ? 'BEAR' : 'NEUTRAL';
  }
  if (strategyKey === 'rsi') {
    const r = cache.rsi[i];
    if (r == null) return 'NEUTRAL';
    return r > 50 ? 'BULL' : r < 50 ? 'BEAR' : 'NEUTRAL';
  }
  if (strategyKey === 'pullbackLine') {
    const lookback = Math.max(2, Math.round(num(params.lookback, 20)));
    const warningPct = num(params.warningPct, 4);
    const high = bars.slice(Math.max(0, i - lookback + 1), i + 1).reduce((m, b) => Math.max(m, b.high), 0);
    if (!high) return 'NEUTRAL';
    const close = bars[i].close;
    return close > high * (1 - warningPct / 100) ? 'BULL' : 'BEAR';
  }
  return 'NEUTRAL';
}

function directionReason(strategyKey: string, i: number): string {
  if (strategyKey === 'ma3ma8') return `MA3/MA8 方向切换 @${i}`;
  if (strategyKey === 'macd') return `MACD DIF 方向切换 @${i}`;
  if (strategyKey === 'macdFast') return `MACD 快速 DIF 方向切换 @${i}`;
  if (strategyKey === 'obv') return `OBV 与 30 日均线方向切换 @${i}`;
  if (strategyKey === 'rsi') return `RSI 50 分界方向切换 @${i}`;
  if (strategyKey === 'pullbackLine') return `回跌线方向切换 @${i}`;
  return `方向切换 @${i}`;
}

/** 指标规则：逐日产出信号（收盘出信号，服务层次日开盘成交） */
export function evaluateIndicatorRule(
  ruleType: IndicatorRuleType,
  strategyKey: string,
  params: Record<string, any>,
  bars: TestBar[],
  cache: IndicatorCache,
): RuleSignal[] {
  const signals: RuleSignal[] = [];

  if (ruleType === 'direction_follow') {
    let prev: 'BULL' | 'BEAR' | 'NEUTRAL' | null = null;
    for (let i = 0; i < bars.length; i += 1) {
      const dir = directionAt(strategyKey, bars, cache, i, params);
      if (dir === 'NEUTRAL') continue;
      if (dir === 'BULL' && prev !== 'BULL') {
        signals.push({ index: i, date: bars[i].date, action: 'BUY', reason: directionReason(strategyKey, i) });
      } else if (dir === 'BEAR' && prev === 'BULL') {
        signals.push({ index: i, date: bars[i].date, action: 'SELL', reason: directionReason(strategyKey, i) });
      }
      prev = dir;
    }
    return signals;
  }

  if (ruleType === 'ma_cross') {
    const fast = Math.max(1, Math.round(num(params.fast, 3)));
    const slow = Math.max(fast + 1, Math.round(num(params.slow, 8)));
    const closes = bars.map((b) => b.close);
    const f = sma(closes, fast);
    const s = sma(closes, slow);
    for (let i = 1; i < bars.length; i += 1) {
      if (crossUp(f, s, i)) signals.push({ index: i, date: bars[i].date, action: 'BUY', reason: `MA${fast} 上穿 MA${slow}` });
      if (crossDown(f, s, i)) signals.push({ index: i, date: bars[i].date, action: 'SELL', reason: `MA${fast} 下穿 MA${slow}` });
    }
    return signals;
  }

  if (ruleType === 'macd_cross') {
    const fast = Math.max(1, Math.round(num(params.fast, 12)));
    const slow = Math.max(fast + 1, Math.round(num(params.slow, 26)));
    const signal = Math.max(1, Math.round(num(params.signal, 9)));
    const m = calcMacd(bars, fast, slow, signal);
    for (let i = 1; i < bars.length; i += 1) {
      if (crossUp(m.dif, m.dea, i)) signals.push({ index: i, date: bars[i].date, action: 'BUY', reason: `DIF 上穿 DEA（${fast}/${slow}/${signal}）` });
      if (crossDown(m.dif, m.dea, i)) signals.push({ index: i, date: bars[i].date, action: 'SELL', reason: `DIF 下穿 DEA（${fast}/${slow}/${signal}）` });
    }
    return signals;
  }

  if (ruleType === 'rsi_threshold') {
    const period = Math.max(2, Math.round(num(params.period, 14)));
    const buyBelow = num(params.buyBelow, 30);
    const sellAbove = num(params.sellAbove, 70);
    const rsi = period === 14 ? cache.rsi : calcRsi(bars, period);
    for (let i = 0; i < bars.length; i += 1) {
      const v = rsi[i];
      if (v == null) continue;
      if (v <= buyBelow) signals.push({ index: i, date: bars[i].date, action: 'BUY', reason: `RSI(${period}) ${v.toFixed(2)} ≤ ${buyBelow}` });
      else if (v >= sellAbove) signals.push({ index: i, date: bars[i].date, action: 'SELL', reason: `RSI(${period}) ${v.toFixed(2)} ≥ ${sellAbove}` });
    }
    return signals;
  }

  if (ruleType === 'obv_cross') {
    const maPeriod = Math.max(2, Math.round(num(params.maPeriod, 30)));
    const { obv, obvMa } = maPeriod === 30 ? cache : calcObv(bars, maPeriod);
    for (let i = 1; i < bars.length; i += 1) {
      if (crossUp(obv, obvMa, i)) signals.push({ index: i, date: bars[i].date, action: 'BUY', reason: `OBV 上穿 ${maPeriod} 日均线` });
      if (crossDown(obv, obvMa, i)) signals.push({ index: i, date: bars[i].date, action: 'SELL', reason: `OBV 下穿 ${maPeriod} 日均线` });
    }
    return signals;
  }

  // price_breakout
  const lookback = Math.max(2, Math.round(num(params.lookback, 20)));
  for (let i = lookback; i < bars.length; i += 1) {
    const prior = bars.slice(i - lookback, i);
    const high = Math.max(...prior.map((b) => b.high));
    const low = Math.min(...prior.map((b) => b.low));
    if (bars[i].close > high) signals.push({ index: i, date: bars[i].date, action: 'BUY', reason: `收盘突破前 ${lookback} 日最高 ${high.toFixed(2)}` });
    if (bars[i].close < low) signals.push({ index: i, date: bars[i].date, action: 'SELL', reason: `收盘跌破前 ${lookback} 日最低 ${low.toFixed(2)}` });
  }
  return signals;
}

export function createConditionState(): ConditionState {
  return { anchorPrice: null, peakPrice: null, executed: false };
}

function hasPosition(position: number): boolean {
  return position > 0;
}

/**
 * 条件单规则：按当日 high/low 判断触发，返回买卖触发价。
 * 成交价由服务层按「触发价与开盘价更优者」执行。
 */
export function evaluateConditionOrderDay(
  ruleType: ConditionRuleType,
  params: Record<string, any>,
  state: ConditionState,
  bar: TestBar,
  position: number,
  avgCost: number,
): ConditionDecision {
  const next: ConditionState = { ...state };
  let buyTrigger: number | null = null;
  let sellTrigger: number | null = null;
  let buyReason = '';
  let sellReason = '';

  if (ruleType === 'grid') {
    const upPct = num(params.upPct, 2.2);
    const downPct = num(params.downPct, 2);
    if (next.anchorPrice == null) next.anchorPrice = bar.close;
    const anchor = next.anchorPrice;
    const buy = anchor * (1 - downPct / 100);
    const sell = anchor * (1 + upPct / 100);
    if (bar.low <= buy) {
      buyTrigger = buy;
      buyReason = `网格买入：价格 ≤ 基准 ${anchor.toFixed(2)} × (1-${downPct}%)`;
    }
    if (bar.high >= sell) {
      sellTrigger = sell;
      sellReason = `网格卖出：价格 ≥ 基准 ${anchor.toFixed(2)} × (1+${upPct}%)`;
    }
    return { buyTrigger, sellTrigger, buyReason, sellReason, state: next };
  }

  if (ruleType === 'tp_sl') {
    if (!hasPosition(position)) return { buyTrigger: null, sellTrigger: null, buyReason: '', sellReason: '', state: next };
    const tp = num(params.takeProfitPct, 10);
    const sl = num(params.stopLossPct, 5);
    const cost = avgCost > 0 ? avgCost : bar.close;
    const takeProfit = cost * (1 + tp / 100);
    const stopLoss = cost * (1 - sl / 100);
    if (bar.high >= takeProfit) {
      sellTrigger = takeProfit;
      sellReason = `止盈：价格 ≥ 成本 ${cost.toFixed(2)} × (1+${tp}%)`;
    } else if (bar.low <= stopLoss) {
      sellTrigger = stopLoss;
      sellReason = `止损：价格 ≤ 成本 ${cost.toFixed(2)} × (1-${sl}%)`;
    }
    return { buyTrigger: null, sellTrigger, buyReason: '', sellReason, state: next };
  }

  if (ruleType === 'pullback_sell') {
    const pct = num(params.pullbackPct, 5);
    next.peakPrice = Math.max(next.peakPrice ?? bar.high, bar.high);
    if (!hasPosition(position)) return { buyTrigger: null, sellTrigger: null, buyReason: '', sellReason: '', state: next };
    const trigger = next.peakPrice * (1 - pct / 100);
    if (bar.low <= trigger) {
      sellTrigger = trigger;
      sellReason = `回落卖出：峰值 ${next.peakPrice.toFixed(2)} 回落 ${pct}%`;
    }
    return { buyTrigger: null, sellTrigger, buyReason: '', sellReason, state: next };
  }

  if (ruleType === 'dip_buy') {
    if (next.executed) return { buyTrigger: null, sellTrigger: null, buyReason: '', sellReason: '', state: next };
    const pct = num(params.dipPct, 5);
    if (next.anchorPrice == null) next.anchorPrice = num(params.anchorPrice, bar.close);
    const trigger = next.anchorPrice * (1 - pct / 100);
    if (bar.low <= trigger) {
      buyTrigger = trigger;
      buyReason = `反弹买入：价格 ≤ 基准 ${next.anchorPrice.toFixed(2)} × (1-${pct}%)`;
    }
    return { buyTrigger, sellTrigger: null, buyReason, sellReason: '', state: next };
  }

  // rise_sell
  if (next.executed || !hasPosition(position)) {
    return { buyTrigger: null, sellTrigger: null, buyReason: '', sellReason: '', state: next };
  }
  {
    const pct = num(params.risePct, 5);
    if (next.anchorPrice == null) next.anchorPrice = num(params.anchorPrice, bar.close);
    const trigger = next.anchorPrice * (1 + pct / 100);
    if (bar.high >= trigger) {
      sellTrigger = trigger;
      sellReason = `上涨卖出：价格 ≥ 基准 ${next.anchorPrice.toFixed(2)} × (1+${pct}%)`;
    }
    return { buyTrigger: null, sellTrigger, buyReason: '', sellReason, state: next };
  }
}

/** 条件单成交价：买入取触发价与开盘价更低者，卖出取更高者 */
export function conditionFillPrice(side: 'BUY' | 'SELL', trigger: number, bar: TestBar): number {
  return side === 'BUY' ? Math.min(trigger, bar.open) : Math.max(trigger, bar.open);
}

export function isConditionRule(ruleType: string): ruleType is ConditionRuleType {
  return (CONDITION_RULE_TYPES as readonly string[]).includes(ruleType);
}

export function isIndicatorRule(ruleType: string): ruleType is IndicatorRuleType {
  return (INDICATOR_RULE_TYPES as readonly string[]).includes(ruleType);
}
