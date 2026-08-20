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
