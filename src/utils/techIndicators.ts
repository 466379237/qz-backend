/**
 * 技术指标本地计算（基于日K OHLCV）
 * 参数对齐通达信/东财常见默认：MACD(12,26,9)、KDJ(9,3,3)、BOLL(20,2)、SKDJ(9,3)
 * 窗口不足处返回 null，供 AI 复盘注入权威指标快照使用
 */

/** 日K单根结构（与 stockKline.service.getDailyKline 返回对齐） */
type KlineBar = {
  date?: string;
  open?: number;
  close?: number;
  high?: number;
  low?: number;
  volume?: number;
  amount?: number;
};

/**
 * 计算 EMA 序列（指数移动平均）
 * @param values 数值序列
 * @param period 周期
 * @returns 长度与输入一致的序列，窗口不足处为 null
 */
function calcEma(values: Array<number | null | undefined>, period: number): Array<number | null> {
  const result: Array<number | null> = new Array(values.length).fill(null);
  const alpha = 2 / (period + 1);
  let ema: number | null = null;
  let seedSum = 0;
  let seedCount = 0;

  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null || !Number.isFinite(v)) {
      ema = null;
      seedSum = 0;
      seedCount = 0;
      continue;
    }
    if (ema == null) {
      seedSum += v;
      seedCount += 1;
      if (seedCount === period) {
        ema = seedSum / period;
        result[i] = ema;
      }
    } else {
      ema = alpha * v + (1 - alpha) * ema;
      result[i] = ema;
    }
  }
  return result;
}

/**
 * 计算 SMA 序列（简单移动平均，窗口不足处为 null）
 */
function calcSma(values: Array<number | null | undefined>, period: number): Array<number | null> {
  const result: Array<number | null> = new Array(values.length).fill(null);
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) continue;
    let sum = 0;
    for (let t = i - period + 1; t <= i; t++) {
      const v = values[t];
      if (v == null || !Number.isFinite(v)) {
        sum = Number.NaN;
        break;
      }
      sum += v;
    }
    if (Number.isFinite(sum)) result[i] = sum / period;
  }
  return result;
}

/**
 * 计算 MA3/MA8 移动平均线（简单移动平均，38战法用）
 * @param klines 升序日K
 * @returns { ma3, ma8 } 各序列与输入等长，窗口不足处为 null
 */
export function calcMa3Ma8(klines: KlineBar[]): { ma3: Array<number | null>; ma8: Array<number | null> } {
  const closes = klines.map((k) => Number(k.close));
  return {
    ma3: calcSma(closes, 3),
    ma8: calcSma(closes, 8),
  };
}

/**
 * 计算任意周期的简单移动平均序列（供技术面判断复用）
 * 与 calcMa3Ma8 同口径：窗口不足处为 null，不改变现有函数行为
 */
export function calcSmaSeries(klines: KlineBar[], period: number): Array<number | null> {
  const closes = (Array.isArray(klines) ? klines : []).map((k) => Number(k.close));
  return calcSma(closes, Math.max(1, Math.floor(Number(period) || 1)));
}

/**
 * 计算 MACD（12,26,9）
 * @param klines 升序日K
 * @returns { dif, dea, macd } 各序列与输入等长，窗口不足处为 null
 */
export function calcMacd(
  klines: KlineBar[],
  fast = 12,
  slow = 26,
  signal = 9,
): { dif: Array<number | null>; dea: Array<number | null>; macd: Array<number | null> } {
  const closes = klines.map((k) => Number(k.close));
  const emaFast = calcEma(closes, fast);
  const emaSlow = calcEma(closes, slow);
  const dif = closes.map((_, i) => {
    if (emaFast[i] == null || emaSlow[i] == null) return null;
    return emaFast[i]! - emaSlow[i]!;
  });
  const dea = calcEma(dif, signal);
  const macd = dif.map((d, i) => {
    if (d == null || dea[i] == null) return null;
    return 2 * (d - dea[i]!);
  });
  return { dif, dea, macd };
}

/**
 * 计算 KDJ（9,3,3）
 * @param klines 升序日K
 * @returns { k, d, j } 各序列与输入等长，窗口不足处为 null
 */
export function calcKdj(
  klines: KlineBar[],
  period = 9,
  kSmooth = 3,
  dSmooth = 3,
): { k: Array<number | null>; d: Array<number | null>; j: Array<number | null> } {
  const len = klines.length;
  const k: Array<number | null> = new Array(len).fill(null);
  const d: Array<number | null> = new Array(len).fill(null);
  const j: Array<number | null> = new Array(len).fill(null);

  let prevK = 50;
  let prevD = 50;

  for (let i = 0; i < len; i++) {
    if (i < period - 1) continue;

    let highest = -Infinity;
    let lowest = Infinity;
    for (let t = i - period + 1; t <= i; t++) {
      const high = Number(klines[t].high);
      const low = Number(klines[t].low);
      if (Number.isFinite(high) && high > highest) highest = high;
      if (Number.isFinite(low) && low < lowest) lowest = low;
    }

    const close = Number(klines[i].close);
    let rsv = 50;
    if (Number.isFinite(close) && highest !== lowest) {
      rsv = ((close - lowest) / (highest - lowest)) * 100;
    }

    const curK = (prevK * (kSmooth - 1) + rsv) / kSmooth;
    const curD = (prevD * (dSmooth - 1) + curK) / dSmooth;
    const curJ = 3 * curK - 2 * curD;

    k[i] = curK;
    d[i] = curD;
    j[i] = curJ;
    prevK = curK;
    prevD = curD;
  }

  return { k, d, j };
}

/**
 * 计算布林带 BOLL（20,2）
 * @param klines 升序日K
 * @returns { mid, upper, lower } 各序列与输入等长，窗口不足处为 null
 */
export function calcBoll(
  klines: KlineBar[],
  period = 20,
  stdMult = 2,
): { mid: Array<number | null>; upper: Array<number | null>; lower: Array<number | null> } {
  const len = klines.length;
  const mid: Array<number | null> = new Array(len).fill(null);
  const upper: Array<number | null> = new Array(len).fill(null);
  const lower: Array<number | null> = new Array(len).fill(null);

  for (let i = 0; i < len; i++) {
    if (i < period - 1) continue;

    let sum = 0;
    for (let t = i - period + 1; t <= i; t++) {
      sum += Number(klines[t].close);
    }
    const mean = sum / period;

    let variance = 0;
    for (let t = i - period + 1; t <= i; t++) {
      const diff = Number(klines[t].close) - mean;
      variance += diff * diff;
    }
    const std = Math.sqrt(variance / period);

    mid[i] = mean;
    upper[i] = mean + stdMult * std;
    lower[i] = mean - stdMult * std;
  }

  return { mid, upper, lower };
}

/**
 * 计算 SKDJ（慢速随机指标，9,3）
 * 官方通达信/东财公式：
 *   LOWV := LLV(LOW,N); HIGHV := HHV(HIGH,N);
 *   RSV  := EMA((CLOSE-LOWV)/(HIGHV-LOWV)*100, M);   // RSV 先做 M 日指数平滑
 *   K    := EMA(RSV, M);
 *   D    := MA(K, M);
 * @param klines 升序日K
 * @returns { k, d } 各序列与输入等长，窗口不足处为 null
 */
export function calcSkdj(
  klines: KlineBar[],
  period = 9,
  smooth = 3,
): { k: Array<number | null>; d: Array<number | null> } {
  const len = klines.length;
  const rawRsv: Array<number | null> = new Array(len).fill(null);

  for (let i = 0; i < len; i++) {
    if (i < period - 1) continue;
    let highest = -Infinity;
    let lowest = Infinity;
    for (let t = i - period + 1; t <= i; t++) {
      const high = Number(klines[t].high);
      const low = Number(klines[t].low);
      if (Number.isFinite(high) && high > highest) highest = high;
      if (Number.isFinite(low) && low < lowest) lowest = low;
    }
    const close = Number(klines[i].close);
    if (Number.isFinite(close) && highest !== lowest) {
      rawRsv[i] = ((close - lowest) / (highest - lowest)) * 100;
    }
  }

  // 官方公式：RSV 本身先做 M 日 EMA，再对 RSV 做 M 日 EMA 得到 K
  const rsv = calcEma(rawRsv, smooth);
  const k = calcEma(rsv, smooth);
  const d = calcSma(k, smooth);
  return { k, d };
}

/**
 * 一次性计算 BOLL / MACD / KDJ / SKDJ
 * @param klines 升序日K
 */
export function calcStockIndicators(klines: KlineBar[]) {
  const list = Array.isArray(klines) ? klines : [];
  return {
    boll: calcBoll(list),
    macd: calcMacd(list),
    kdj: calcKdj(list),
    skdj: calcSkdj(list),
  };
}

/**
 * 计算 RSI（相对强弱指标，Wilder 平滑，14 周期）
 * 数值越高越接近超买（>70），越低越接近超卖（<30）
 * @param klines 升序日K
 * @param period 周期（默认 14）
 * @returns 序列，窗口不足处为 null
 */
export function calcRsi(klines: KlineBar[], period = 14): Array<number | null> {
  const list = Array.isArray(klines) ? klines : [];
  const len = list.length;
  const result: Array<number | null> = new Array(len).fill(null);
  if (len <= period) return result;

  // 首个 RSI 用前 period 根涨跌幅的简单均值初始化
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = Number(list[i].close) - Number(list[i - 1].close);
    if (!Number.isFinite(diff)) continue;
    if (diff >= 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  result[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  // Wilder 平滑递推
  for (let i = period + 1; i < len; i++) {
    const diff = Number(list[i].close) - Number(list[i - 1].close);
    const gain = Number.isFinite(diff) && diff > 0 ? diff : 0;
    const loss = Number.isFinite(diff) && diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    result[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return result;
}

/**
 * 计算 OBV（能量潮指标）
 * 收盘价涨当日累加成交量、跌当日累减、平盘不变；反映量能资金流向
 * OBV 高于其均线 = 量能配合（资金流入），低于 = 量能不济（资金流出）
 * @param klines 升序日K（volume 单位：手）
 * @param maPeriod OBV 均线周期（默认 30）
 * @returns { obv, obvMa } 各序列与输入等长，OBV 首根为 0，均线窗口不足处为 null
 */
export function calcObv(klines: KlineBar[], maPeriod = 30): {
  obv: Array<number | null>;
  obvMa: Array<number | null>;
} {
  const list = Array.isArray(klines) ? klines : [];
  const len = list.length;
  const obv: Array<number | null> = new Array(len).fill(null);
  let acc = 0;
  for (let i = 0; i < len; i++) {
    if (i === 0) {
      obv[0] = 0;
      continue;
    }
    const close = Number(list[i].close);
    const prevClose = Number(list[i - 1].close);
    const volume = Number(list[i].volume);
    if (!Number.isFinite(close) || !Number.isFinite(prevClose) || !Number.isFinite(volume)) {
      // 无效数据不推进累计值，保留 null 占位
      obv[i] = null;
      continue;
    }
    if (close > prevClose) acc += volume;
    else if (close < prevClose) acc -= volume;
    obv[i] = acc;
  }
  return { obv, obvMa: calcSma(obv, maPeriod) };
}

/**
 * 计算 ATR（平均真实波幅，Wilder 平滑，14 周期）
 * 反映真实波动幅度，用于波动率与止损位参考
 * @param klines 升序日K
 * @param period 周期（默认 14）
 * @returns 序列，窗口不足处为 null
 */
export function calcAtr(klines: KlineBar[], period = 14): Array<number | null> {
  const list = Array.isArray(klines) ? klines : [];
  const len = list.length;
  const result: Array<number | null> = new Array(len).fill(null);
  if (len <= period) return result;

  // 计算每根 K 的 TR（真实波幅）
  let prevClose = Number(list[0].close);
  const trs: number[] = new Array(len).fill(0);
  for (let i = 0; i < len; i++) {
    const high = Number(list[i].high);
    const low = Number(list[i].low);
    if (Number.isFinite(high) && Number.isFinite(low)) {
      trs[i] = high - low;
      if (Number.isFinite(prevClose)) {
        trs[i] = Math.max(trs[i], Math.abs(high - prevClose), Math.abs(low - prevClose));
      }
    }
    prevClose = Number(list[i].close);
  }

  // 首个 ATR 用前 period 根 TR 的简单均值初始化，其后 Wilder 平滑
  let atr = 0;
  for (let i = 1; i <= period; i++) atr += trs[i];
  atr /= period;
  result[period] = atr;
  for (let i = period + 1; i < len; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
    result[i] = atr;
  }
  return result;
}

/**
 * 计算 Supertrend（超级趋势，10,3）
 * 基于 ATR 与 (high+low)/2 构造上下轨，收盘价穿越翻转趋势；
 * 趋势向上时 line 为支撑位，向下时为压力位
 * @param klines 升序日K
 * @param period ATR 周期（默认 10）
 * @param multiplier 倍数（默认 3）
 * @returns { trend, line } 各序列与输入等长，窗口不足处为 null
 */
export function calcSupertrend(
  klines: KlineBar[],
  period = 10,
  multiplier = 3,
): { trend: Array<'up' | 'down' | null>; line: Array<number | null> } {
  const list = Array.isArray(klines) ? klines : [];
  const len = list.length;
  const trend: Array<'up' | 'down' | null> = new Array(len).fill(null);
  const line: Array<number | null> = new Array(len).fill(null);
  const atr = calcAtr(list, period);

  let prevFinalUpper = Number.NaN;
  let prevFinalLower = Number.NaN;
  let prevTrend: 'up' | 'down' | null = null;

  for (let i = 0; i < len; i++) {
    const atrV = atr[i];
    if (atrV == null) continue;
    const high = Number(list[i].high);
    const low = Number(list[i].low);
    const close = Number(list[i].close);
    if (!Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) continue;
    const hl2 = (high + low) / 2;
    const basicUpper = hl2 + multiplier * atrV;
    const basicLower = hl2 - multiplier * atrV;

    // 上下轨递推：趋势中只沿趋势方向延伸，不反向收缩
    let finalUpper: number;
    let finalLower: number;
    if (prevTrend === 'up') {
      finalUpper = Math.max(basicUpper, prevFinalUpper);
      finalLower = Math.min(basicLower, prevFinalLower);
    } else if (prevTrend === 'down') {
      finalUpper = Math.min(basicUpper, prevFinalUpper);
      finalLower = Math.max(basicLower, prevFinalLower);
    } else {
      finalUpper = basicUpper;
      finalLower = basicLower;
    }

    // 初始方向按收盘价相对 HL2 判断，其后按收盘穿越最终轨翻转
    let t: 'up' | 'down';
    if (prevTrend === null) {
      t = close > hl2 ? 'up' : 'down';
    } else if (prevTrend === 'up') {
      t = close < finalLower ? 'down' : 'up';
    } else {
      t = close > finalUpper ? 'up' : 'down';
    }

    trend[i] = t;
    line[i] = t === 'up' ? finalLower : finalUpper;
    prevFinalUpper = finalUpper;
    prevFinalLower = finalLower;
    prevTrend = t;
  }

  return { trend, line };
}

/**
 * 计算成交量统计（最新量 + 5/10 日均量 + 量比）
 * 供「资金/量能验证」维度判断放量/缩量
 * @param klines 升序日K
 * @returns 最新成交量与均量统计；无有效量能时返回 null
 */
export function calcVolumeStats(klines: KlineBar[]): {
  volume: number;
  avg5: number | null;
  avg10: number | null;
  ratio5: number | null;
  ratio10: number | null;
} | null {
  const list = Array.isArray(klines) ? klines : [];
  if (!list.length) return null;
  const vols = list.map((k) => Number(k.volume));
  const last = vols[vols.length - 1];
  if (!Number.isFinite(last) || last <= 0) return null;

  const avg = (n: number): number | null => {
    const slice = vols.slice(-n).filter((v) => Number.isFinite(v) && v > 0);
    return slice.length ? slice.reduce((a, b) => a + b, 0) / slice.length : null;
  };
  const avg5 = avg(5);
  const avg10 = avg(10);
  return {
    volume: last,
    avg5,
    avg10,
    ratio5: avg5 ? last / avg5 : null,
    ratio10: avg10 ? last / avg10 : null,
  };
}

/** 摆动点结构（分形：左右各 window 根内无更高/更低） */
export type SwingPoint = { index: number; value: number };

/**
 * 计算摆动高/低点（分形结构）
 * @param klines 升序日K
 * @param window 左右比较根数（默认 2）
 * @returns 摆动高/低点数组（按日期升序）
 */
export function calcSwingPoints(klines: KlineBar[], window = 2): { highs: SwingPoint[]; lows: SwingPoint[] } {
  const list = Array.isArray(klines) ? klines : [];
  const highs: SwingPoint[] = [];
  const lows: SwingPoint[] = [];
  for (let i = window; i < list.length - window; i++) {
    const hi = Number(list[i].high);
    const lo = Number(list[i].low);
    let isHigh = Number.isFinite(hi);
    let isLow = Number.isFinite(lo);
    for (let j = i - window; j <= i + window; j++) {
      if (j === i) continue;
      const h = Number(list[j].high);
      const l = Number(list[j].low);
      if (Number.isFinite(h) && h > hi) isHigh = false;
      if (Number.isFinite(l) && l < lo) isLow = false;
    }
    if (isHigh) highs.push({ index: i, value: hi });
    if (isLow) lows.push({ index: i, value: lo });
  }
  return { highs, lows };
}

/**
 * 计算 Fibonacci 回撤位（基于近期摆动高/低，无摆动时回退窗口最高/最低）
 * 供「支撑/阻力位」维度参考关键回撤价位
 * @param klines 升序日K
 * @returns 摆动高/低、回撤位与收盘价所处区间；数据不足返回 null
 */
export function calcFibonacciLevels(klines: KlineBar[]): {
  swingHigh: number;
  swingLow: number;
  levels: Array<{ ratio: number; price: number }>;
  zone: string;
} | null {
  const list = Array.isArray(klines) ? klines : [];
  if (!list.length) return null;
  const { highs, lows } = calcSwingPoints(list);

  // 优先取最近一组摆动高/低，缺失则回退窗口最高/最低
  let swingHigh = highs.length ? highs[highs.length - 1].value : Number.NEGATIVE_INFINITY;
  let swingLow = lows.length ? lows[lows.length - 1].value : Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let min = Number.POSITIVE_INFINITY;
  for (const k of list) {
    const h = Number(k.high);
    const l = Number(k.low);
    if (Number.isFinite(h) && h > max) max = h;
    if (Number.isFinite(l) && l < min) min = l;
  }
  if (!Number.isFinite(swingHigh)) swingHigh = max;
  if (!Number.isFinite(swingLow)) swingLow = min;
  if (!Number.isFinite(swingHigh) || !Number.isFinite(swingLow) || swingHigh <= swingLow) return null;

  const ratios = [0.236, 0.382, 0.5, 0.618, 0.786];
  const levels = ratios.map((r) => ({ ratio: r, price: swingHigh - (swingHigh - swingLow) * r }));

  // 收盘价落在哪个回撤区间（含两端）
  const close = Number(list[list.length - 1].close);
  let zone = '';
  if (Number.isFinite(close)) {
    if (close >= swingHigh) zone = '高于波段高点';
    else if (close <= swingLow) zone = '低于波段低点';
    else {
      const all = [
        { ratio: 0, price: swingHigh },
        ...levels,
        { ratio: 1, price: swingLow },
      ];
      for (let i = 0; i < all.length - 1; i++) {
        if (close <= all[i].price && close >= all[i + 1].price) {
          const up = all[i].ratio === 0 ? '波段高点' : `${(all[i].ratio * 100).toFixed(1)}%回撤`;
          const down = all[i + 1].ratio === 1 ? '波段低点' : `${(all[i + 1].ratio * 100).toFixed(1)}%回撤`;
          zone = `${up}与${down}之间`;
          break;
        }
      }
    }
  }
  return { swingHigh, swingLow, levels, zone };
}

/**
 * 计算 SMC 快照（市场结构 + 结构突破 + 近端供需区）
 * 启发式推导，供 AI 判断市场结构（SMC）与供需区参考
 * @param klines 升序日K
 * @returns 市场结构/突破方向/近端价格密集区；摆动点不足时返回空结构
 */
export function calcSmcSnapshot(klines: KlineBar[]): {
  structure: 'bullish' | 'bearish' | 'neutral' | null;
  breakSide: 'up' | 'down' | null;
  zone: { low: number; high: number } | null;
  lastSwingHigh: number | null;
  lastSwingLow: number | null;
} {
  const list = Array.isArray(klines) ? klines : [];
  const empty = {
    structure: null,
    breakSide: null,
    zone: null,
    lastSwingHigh: null,
    lastSwingLow: null,
  };
  if (!list.length) return empty;
  const { highs, lows } = calcSwingPoints(list);
  if (!highs.length || !lows.length) return empty;

  const lastSwingHigh = highs[highs.length - 1].value;
  const lastSwingLow = lows[lows.length - 1].value;

  // 市场结构：比较最近两组摆动高/低（高高低低→上升，低高低高→下降）
  const prevHigh = highs.length >= 2 ? highs[highs.length - 2].value : null;
  const prevLow = lows.length >= 2 ? lows[lows.length - 2].value : null;
  let structure: 'bullish' | 'bearish' | 'neutral' = 'neutral';
  if (prevHigh != null && prevLow != null) {
    const hh = lastSwingHigh > prevHigh;
    const hl = lastSwingLow > prevLow;
    const lh = lastSwingHigh < prevHigh;
    const ll = lastSwingLow < prevLow;
    if (hh && hl) structure = 'bullish';
    else if (lh && ll) structure = 'bearish';
  }

  // 结构突破：收盘突破最近摆动高 / 跌破最近摆动低
  const close = Number(list[list.length - 1].close);
  let breakSide: 'up' | 'down' | null = null;
  if (Number.isFinite(close)) {
    if (close > lastSwingHigh) breakSide = 'up';
    else if (close < lastSwingLow) breakSide = 'down';
  }

  // 近端供需区：最近 10 根 K 的价格密集区间
  const recent = list.slice(-10);
  let zLow = Number.POSITIVE_INFINITY;
  let zHigh = Number.NEGATIVE_INFINITY;
  for (const k of recent) {
    const l = Number(k.low);
    const h = Number(k.high);
    if (Number.isFinite(l) && l < zLow) zLow = l;
    if (Number.isFinite(h) && h > zHigh) zHigh = h;
  }
  const zone =
    Number.isFinite(zLow) && Number.isFinite(zHigh) && zLow < zHigh ? { low: zLow, high: zHigh } : null;

  return { structure, breakSide, zone, lastSwingHigh, lastSwingLow };
}
