/**
 * 筹码分布估算与阶段判断（纯函数，基于日K OHLCV + 流通股本）
 *
 * 算法为业界通用近似（非东财官方逐价位数据）：
 * 1. 价格分箱：窗口内 min(low)~max(high) 等距 80 档
 * 2. 逐日换手衰减：每日存量筹码乘 (1 − 当日换手率)，当日成交量按三角分布
 *    （峰值在当日均价 (H+L+C)/3，向 [low, high] 线性衰减）摊入各 bin
 * 3. 派生指标：获利比例 / 平均成本 / 主峰价位 / 90% 成本区间集中度
 *
 * 阶段判断按用户「逐阶段识别清单」（建仓/拉升/洗盘/破位/出货）编码为
 * 确定性规则，阈值集中在 CHIP_STAGE_THRESHOLDS 常量区（经验阈值）。
 */

/** 日K单根结构（与 stockKline.service.getDailyKline 返回对齐） */
export type ChipKlineBar = {
  date?: string;
  open?: number;
  close?: number;
  high?: number;
  low?: number;
  volume?: number;
};

/** 单个价格档筹码 */
export interface ChipBin {
  /** 档位中心价（元） */
  price: number;
  /** 该档筹码量（股） */
  shares: number;
  /** 是否获利盘（档位价 ≤ 现价） */
  isProfit: boolean;
}

/** 筹码分布输出 */
export interface ChipDistribution {
  /** 价格档序列（升序） */
  bins: ChipBin[];
  /** 现价（元，前复权口径） */
  currentPrice: number;
  /** 获利比例 %（现价下方筹码占比） */
  profitRatio: number;
  /** 加权平均成本（元） */
  avgCost: number;
  /** 主峰价位（筹码量最大的档位中心价，元） */
  peakPrice: number;
  /** 主峰 ±5% 价格区间 [下沿, 上沿] */
  peakRange: [number, number];
  /** 90% 筹码成本区间宽度 / 现价（集中度，越小越集中） */
  concentration90: number;
  /** 90% 筹码成本下沿（元） */
  costLow90: number;
  /** 90% 筹码成本上沿（元） */
  costHigh90: number;
}

/** 阶段枚举 */
export type ChipStageKey = 'BUILD' | 'PUMP' | 'WASH' | 'BREAK' | 'EXIT' | 'WATCH';

/** 阶段判断输出 */
export interface ChipStage {
  stage: ChipStageKey;
  /** 中文标签：建仓/拉升/洗盘/破位/出货/观望 */
  label: string;
  /** 命中的关键依据（≤3 条） */
  reasons: string[];
  /** 判读使用的核心指标快照 */
  metrics: {
    profitRatio: number;
    avgCost: number;
    concentration90: number;
    posInRange: number;
    volRatio20: number;
    avgTurnoverPct: number;
    peakShiftBins: number;
  };
}

/** 分箱数（80 档等距，兼顾分辨率与性能） */
const BIN_COUNT = 80;

/** 阶段判断经验阈值（集中管理，便于后续调参） */
const CHIP_STAGE_THRESHOLDS = {
  /** 建仓：现价位于窗口区间位置 ≤ 0.3（低位） */
  BUILD_POS_MAX: 0.3,
  /** 建仓：获利比例 ≥ 65%（底部单峰基本全红） */
  BUILD_PROFIT_MIN: 65,
  /** 建仓：近20日量比 0.8~2（地量→温和放量） */
  BUILD_VOL_RATIO_MIN: 0.8,
  BUILD_VOL_RATIO_MAX: 2.0,
  /** 建仓：日均换手 < 3% */
  BUILD_TURNOVER_MAX: 3,
  /** 拉升：现价位于窗口区间位置 ≥ 0.5 */
  PUMP_POS_MIN: 0.5,
  /** 拉升：获利比例长期 ≥ 80% */
  PUMP_PROFIT_MIN: 80,
  /** 拉升：涨日均量 > 跌日均量 × 1.2（涨放量跌缩量） */
  PUMP_UPDOWN_RATIO_MIN: 1.2,
  /** 峰位移判定：主峰较 20 期前上移超过 1 个箱宽视为「峰上移」 */
  PEAK_SHIFT_BINS: 1,
  /** 洗盘：现价 < 近20日高点 × 0.92（有回调） */
  WASH_PULLBACK_FACTOR: 0.92,
  /** 洗盘：获利比例 ≥ 60%（低位峰还在） */
  WASH_PROFIT_MIN: 60,
  /** 洗盘：回调段量比 < 0.8（明显缩量） */
  WASH_VOL_RATIO_MAX: 0.8,
  /** 破位：现价 < 主峰下沿 × 0.98（砸穿密集峰支撑） */
  BREAK_PEAK_FACTOR: 0.98,
  /** 破位：获利比例 < 50%（获利盘快速转套牢） */
  BREAK_PROFIT_MAX: 50,
  /** 破位：近5日量比 > 1.3（放量下跌） */
  BREAK_VOL_RATIO_MIN: 1.3,
  /** 出货：现价位于窗口区间位置 ≥ 0.7（高位） */
  EXIT_POS_MIN: 0.7,
  /** 出货：单日换手 > 10% 要警惕 */
  EXIT_TURNOVER_ALARM: 10,
  /** 出货：放量滞涨——量比 > 1.5 且近5日涨幅 < 1% */
  EXIT_VOL_RATIO_MIN: 1.5,
  EXIT_STAGFLATION_PCT: 1,
  /** 量能统计窗口（近20日） */
  VOL_WINDOW: 20,
  /** 短期窗口（近5日） */
  SHORT_WINDOW: 5,
};

const STAGE_LABELS: Record<ChipStageKey, string> = {
  BUILD: '建仓',
  PUMP: '拉升',
  WASH: '洗盘',
  BREAK: '破位',
  EXIT: '出货',
  WATCH: '观望',
};

function round(v: number, digits = 2): number {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

/**
 * 计算筹码分布
 * @param klines 日K序列（升序，建议 ≥120 根）
 * @param floatShares 流通股本（股）
 * @param currentPrice 现价（元，前复权口径）
 * @returns 分布结构；输入无效返回 null
 */
export function calcChipDistribution(
  klines: ChipKlineBar[],
  floatShares: number,
  currentPrice: number,
): ChipDistribution | null {
  if (!Array.isArray(klines) || klines.length < 30) return null;
  if (!Number.isFinite(floatShares) || floatShares <= 0) return null;
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;

  // 1. 价格分箱：窗口内 min(low)~max(high) 等距 BIN_COUNT 档
  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const k of klines) {
    const lo = Number(k.low);
    const hi = Number(k.high);
    if (Number.isFinite(lo) && lo > 0) minLow = Math.min(minLow, lo);
    if (Number.isFinite(hi) && hi > 0) maxHigh = Math.max(maxHigh, hi);
  }
  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) return null;

  const binWidth = (maxHigh - minLow) / BIN_COUNT;
  const binIndexOf = (price: number): number => {
    const idx = Math.floor((price - minLow) / binWidth);
    return Math.min(Math.max(idx, 0), BIN_COUNT - 1);
  };
  const binCenter = (idx: number): number => minLow + (idx + 0.5) * binWidth;

  // 2. 逐日换手衰减 + 三角分布摊入
  const bins = new Array<number>(BIN_COUNT).fill(0);
  for (const k of klines) {
    const vol = Number(k.volume);
    const dayLow = Number(k.low);
    const dayHigh = Number(k.high);
    const dayClose = Number(k.close);
    if (!Number.isFinite(vol) || vol <= 0) continue;
    if (!Number.isFinite(dayLow) || !Number.isFinite(dayHigh) || !Number.isFinite(dayClose)) continue;

    // 当日换手率（限幅 0~1）
    const turnover = Math.min(Math.max(vol / floatShares, 0), 1);
    // 存量筹码整体衰减
    for (let i = 0; i < BIN_COUNT; i++) bins[i] *= 1 - turnover;

    // 当日成交量按三角分布摊入 [low, high] 覆盖的 bin（峰值在均价 (H+L+C)/3）
    const avgPrice = (dayHigh + dayLow + dayClose) / 3;
    const peakIdx = binIndexOf(avgPrice);
    const loIdx = binIndexOf(dayLow);
    const hiIdx = binIndexOf(dayHigh);
    const from = Math.min(loIdx, hiIdx);
    const to = Math.max(loIdx, hiIdx);

    // 三角权重：距峰值 bin 越远权重越低；区间退化为单点时全量落峰 bin
    let weightSum = 0;
    const weights: number[] = [];
    for (let i = from; i <= to; i++) {
      const dist = Math.abs(i - peakIdx);
      const maxDist = Math.max(to - from, 1) / 2 + 0.5;
      const w = Math.max(1 - dist / maxDist, 0.05);
      weights.push(w);
      weightSum += w;
    }
    for (let j = 0; j < weights.length; j++) {
      bins[from + j] += (vol * weights[j]) / weightSum;
    }
  }

  const totalShares = bins.reduce((s, v) => s + v, 0);
  if (totalShares <= 0) return null;

  // 3. 派生指标
  const chipBins: ChipBin[] = bins.map((shares, i) => ({
    price: round(binCenter(i), 3),
    shares: round(shares, 0),
    isProfit: binCenter(i) <= currentPrice,
  }));

  const profitShares = bins.reduce((s, v, i) => (binCenter(i) <= currentPrice ? s + v : s), 0);
  const profitRatio = round((profitShares / totalShares) * 100, 1);
  const avgCost = round(bins.reduce((s, v, i) => s + v * binCenter(i), 0) / totalShares, 3);

  let peakIdx = 0;
  for (let i = 1; i < BIN_COUNT; i++) {
    if (bins[i] > bins[peakIdx]) peakIdx = i;
  }
  const peakPrice = round(binCenter(peakIdx), 3);
  const peakRange: [number, number] = [round(peakPrice * 0.95, 3), round(peakPrice * 1.05, 3)];

  // 90% 成本区间：按累计占比 5%~95% 分位取上下沿
  const sortedIdx = bins.map((_, i) => i).sort((a, b) => binCenter(a) - binCenter(b));
  let cum = 0;
  let costLow90 = binCenter(sortedIdx[0]);
  let costHigh90 = binCenter(sortedIdx[sortedIdx.length - 1]);
  let lowSet = false;
  for (const i of sortedIdx) {
    cum += bins[i];
    const pct = cum / totalShares;
    if (!lowSet && pct >= 0.05) {
      costLow90 = binCenter(i);
      lowSet = true;
    }
    if (pct >= 0.95) {
      costHigh90 = binCenter(i);
      break;
    }
  }
  const concentration90 = round(((costHigh90 - costLow90) / currentPrice) * 100, 1);

  return {
    bins: chipBins,
    currentPrice: round(currentPrice, 3),
    profitRatio,
    avgCost,
    peakPrice,
    peakRange,
    concentration90,
    costLow90: round(costLow90, 3),
    costHigh90: round(costHigh90, 3),
  };
}

/** 阶段判断辅助指标（由日K序列计算） */
interface StageMetrics {
  /** 现价在窗口 [minLow, maxHigh] 区间位置 0~1 */
  posInRange: number;
  /** 近20日量比（近20日均量 / 窗口均量） */
  volRatio20: number;
  /** 近20日涨日均量 / 跌日均量 */
  upDownVolRatio: number;
  /** 近20日日均换手 % */
  avgTurnoverPct: number;
  /** 近5日量比（近5日均量 / 窗口均量） */
  volRatio5: number;
  /** 近5日涨幅 % */
  change5dPct: number;
  /** 近20日最高价 */
  high20: number;
  /** 主峰较 20 期前的位移（单位：箱宽，正=上移） */
  peakShiftBins: number;
}

/** 计算阶段判断辅助指标 */
function computeStageMetrics(
  klines: ChipKlineBar[],
  floatShares: number,
  currentPrice: number,
  distribution: ChipDistribution,
): StageMetrics | null {
  const T = CHIP_STAGE_THRESHOLDS;
  const n = klines.length;
  const window = Math.min(T.VOL_WINDOW, n);
  const recent = klines.slice(n - window);

  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const k of klines) {
    const lo = Number(k.low);
    const hi = Number(k.high);
    if (Number.isFinite(lo) && lo > 0) minLow = Math.min(minLow, lo);
    if (Number.isFinite(hi) && hi > 0) maxHigh = Math.max(maxHigh, hi);
  }
  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) return null;

  const allVols = klines.map((k) => Number(k.volume)).filter((v) => Number.isFinite(v) && v > 0);
  const baseAvgVol = allVols.reduce((s, v) => s + v, 0) / (allVols.length || 1);

  const recentVols = recent.map((k) => Number(k.volume) || 0);
  const avgVol20 = recentVols.reduce((s, v) => s + v, 0) / (recentVols.length || 1);
  const volRatio20 = baseAvgVol > 0 ? avgVol20 / baseAvgVol : 1;

  // 近20日涨日/跌日均量（收盘 >= 开盘 视为涨日）
  const upVols: number[] = [];
  const downVols: number[] = [];
  for (const k of recent) {
    const v = Number(k.volume) || 0;
    if (Number(k.close) >= Number(k.open)) upVols.push(v);
    else downVols.push(v);
  }
  const avgUp = upVols.length ? upVols.reduce((s, v) => s + v, 0) / upVols.length : 0;
  const avgDown = downVols.length ? downVols.reduce((s, v) => s + v, 0) / downVols.length : 0;
  const upDownVolRatio = avgDown > 0 ? avgUp / avgDown : avgUp > 0 ? 99 : 1;

  const avgTurnoverPct = (avgVol20 / floatShares) * 100;

  const short = klines.slice(n - Math.min(T.SHORT_WINDOW, n));
  const shortVols = short.map((k) => Number(k.volume) || 0);
  const avgVol5 = shortVols.reduce((s, v) => s + v, 0) / (shortVols.length || 1);
  const volRatio5 = baseAvgVol > 0 ? avgVol5 / baseAvgVol : 1;

  const close5Ago = Number(klines[Math.max(0, n - 1 - T.SHORT_WINDOW)]?.close);
  const lastClose = Number(klines[n - 1]?.close) || currentPrice;
  const change5dPct = close5Ago > 0 ? ((lastClose - close5Ago) / close5Ago) * 100 : 0;

  const high20 = Math.max(...recent.map((k) => Number(k.high) || 0));

  // 主峰位移：用「截至 20 期前」的日K重算一次分布，比较主峰 bin 差
  let peakShiftBins = 0;
  const priorKlines = klines.slice(0, n - T.VOL_WINDOW);
  if (priorKlines.length >= 30) {
    const priorDist = calcChipDistribution(priorKlines, floatShares, currentPrice);
    if (priorDist) {
      const binWidth = (distribution.bins[1]?.price ?? 0) - (distribution.bins[0]?.price ?? 0);
      if (binWidth > 0) {
        peakShiftBins = Math.round((distribution.peakPrice - priorDist.peakPrice) / binWidth);
      }
    }
  }

  return {
    posInRange: (currentPrice - minLow) / (maxHigh - minLow),
    volRatio20,
    upDownVolRatio,
    avgTurnoverPct,
    volRatio5,
    change5dPct,
    high20,
    peakShiftBins,
  };
}

/**
 * 筹码阶段判断（规则引擎）
 * 判定优先级：破位 > 出货 > 拉升 > 洗盘 > 建仓 > 观望（风险信号优先）
 *
 * @param klines 日K序列（升序）
 * @param floatShares 流通股本（股）
 * @param distribution calcChipDistribution 输出
 * @returns 阶段结构；输入不足返回 null
 */
export function classifyStage(
  klines: ChipKlineBar[],
  floatShares: number,
  distribution: ChipDistribution,
): ChipStage | null {
  if (!Array.isArray(klines) || klines.length < 30) return null;
  if (!Number.isFinite(floatShares) || floatShares <= 0) return null;

  const T = CHIP_STAGE_THRESHOLDS;
  const m = computeStageMetrics(klines, floatShares, distribution.currentPrice, distribution);
  if (!m) return null;

  const d = distribution;
  const peakStable = Math.abs(m.peakShiftBins) < T.PEAK_SHIFT_BINS; // 峰没动
  const peakUpMoved = m.peakShiftBins > T.PEAK_SHIFT_BINS; // 峰明显上移

  const metrics = {
    profitRatio: d.profitRatio,
    avgCost: d.avgCost,
    concentration90: d.concentration90,
    posInRange: round(m.posInRange, 2),
    volRatio20: round(m.volRatio20, 2),
    avgTurnoverPct: round(m.avgTurnoverPct, 2),
    peakShiftBins: m.peakShiftBins,
  };

  const build = (stage: ChipStageKey, reasons: string[]): ChipStage => ({
    stage,
    label: STAGE_LABELS[stage],
    reasons: reasons.slice(0, 3),
    metrics,
  });

  // 破位：跌破密集峰支撑 + 获利盘快速掉到50%以下 + 放量下跌
  if (
    d.currentPrice < d.peakRange[0] * T.BREAK_PEAK_FACTOR &&
    d.profitRatio < T.BREAK_PROFIT_MAX &&
    m.volRatio5 > T.BREAK_VOL_RATIO_MIN
  ) {
    return build('BREAK', [
      `现价 ${d.currentPrice} 跌破主峰支撑 ${d.peakRange[0]}`,
      `获利比例 ${d.profitRatio}%（<${T.BREAK_PROFIT_MAX}%，获利盘转套牢）`,
      `近5日量比 ${round(m.volRatio5, 2)}（放量砸穿）`,
    ]);
  }

  // 出货：高位 + 主峰上移（低位峰搬家）+ 高换手或放量滞涨
  if (
    m.posInRange >= T.EXIT_POS_MIN &&
    peakUpMoved &&
    (m.avgTurnoverPct > T.EXIT_TURNOVER_ALARM ||
      (m.volRatio20 > T.EXIT_VOL_RATIO_MIN && Math.abs(m.change5dPct) < T.EXIT_STAGFLATION_PCT))
  ) {
    const reasons = [
      `现价处于区间高位（位置 ${round(m.posInRange, 2)}）`,
      `主峰较20期前上移 ${m.peakShiftBins} 档（低位峰搬家）`,
    ];
    if (m.avgTurnoverPct > T.EXIT_TURNOVER_ALARM) {
      reasons.push(`日均换手 ${round(m.avgTurnoverPct, 1)}%（高换手警惕派发）`);
    } else {
      reasons.push(`放量滞涨：量比 ${round(m.volRatio20, 2)} 而近5日涨幅仅 ${round(m.change5dPct, 1)}%`);
    }
    return build('EXIT', reasons);
  }

  // 拉升：一路往上 + 低位峰不散（获利>80%）+ 涨放量跌缩量
  if (
    m.posInRange >= T.PUMP_POS_MIN &&
    d.profitRatio >= T.PUMP_PROFIT_MIN &&
    peakStable &&
    m.upDownVolRatio > T.PUMP_UPDOWN_RATIO_MIN
  ) {
    return build('PUMP', [
      `获利比例 ${d.profitRatio}%（≥${T.PUMP_PROFIT_MIN}%，主力锁仓）`,
      `主峰 ${d.peakPrice} 未上移（价格涨但峰没散）`,
      `涨日均量为跌日 ${round(m.upDownVolRatio, 2)} 倍（涨放量跌缩量）`,
    ]);
  }

  // 洗盘：回调但跌不深 + 峰几乎不动 + 缩量
  if (
    d.currentPrice < m.high20 * T.WASH_PULLBACK_FACTOR &&
    peakStable &&
    d.profitRatio >= T.WASH_PROFIT_MIN &&
    m.volRatio20 < T.WASH_VOL_RATIO_MAX
  ) {
    return build('WASH', [
      `现价自20日高点回调（${d.currentPrice} < ${round(m.high20, 2)}×${T.WASH_PULLBACK_FACTOR}）`,
      `主峰 ${d.peakPrice} 未动（低位峰还在原位）`,
      `近20日量比 ${round(m.volRatio20, 2)}（缩量回调，非放量出逃）`,
    ]);
  }

  // 建仓：低位横盘 + 底部单峰 + 地量→温和放量
  if (
    m.posInRange <= T.BUILD_POS_MAX &&
    d.currentPrice <= d.peakRange[1] &&
    d.profitRatio >= T.BUILD_PROFIT_MIN &&
    m.volRatio20 >= T.BUILD_VOL_RATIO_MIN &&
    m.volRatio20 <= T.BUILD_VOL_RATIO_MAX &&
    m.avgTurnoverPct < T.BUILD_TURNOVER_MAX
  ) {
    return build('BUILD', [
      `现价处于区间低位（位置 ${round(m.posInRange, 2)}）`,
      `主峰 ${d.peakPrice} 贴近现价下方（底部单峰密集）`,
      `获利比例 ${d.profitRatio}%，日均换手 ${round(m.avgTurnoverPct, 1)}%（温和归拢）`,
    ]);
  }

  // 观望：以上均不满足
  return build('WATCH', [
    `获利比例 ${d.profitRatio}%，平均成本 ${d.avgCost}，90%集中度 ${d.concentration90}%`,
    `量比 ${round(m.volRatio20, 2)}，日均换手 ${round(m.avgTurnoverPct, 1)}%`,
    '未命中建仓/拉升/洗盘/破位/出货特征，建议结合日K趋势、均线、成交量互相印证',
  ]);
}
