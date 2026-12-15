/**
 * 通用技术面判断规则（主力洗盘 / 破位 / 洗盘结束）
 *
 * 输入全部来自服务端计算结果（日K、均线、MACD/BOLL、筹码估算），本文件只做纯函数判定：
 *   - 四种洗盘结构：箱体 / 下降三角 / 上升三角 / 收敛三角
 *   - 破位有效性：收盘跌破支撑 3% 且 2-3 日未收回、均线级别、放量确认、假破位
 *   - 洗盘结束五维：量能 / 价格 / 均线 / 筹码 / 盘面
 *   - 误区护栏：时间窗口、单一信号、高位放量下跌
 *
 * 阈值来源：用户提供的《主力洗盘与破位核心逻辑及判断指南》。
 * 说明：结构识别为规则近似（非形态学精确划分），阈值集中在本文件顶部，便于回测校准。
 */

/** 判断类型：AUTO=全量，其余为聚焦输出 */
export type PatternType = 'AUTO' | 'WASHOUT' | 'BREAKDOWN' | 'WASHOUT_END';

/** 洗盘结构键 */
export type WashoutStructureKey =
  | 'BOX'
  | 'DESCENDING_TRIANGLE'
  | 'ASCENDING_TRIANGLE'
  | 'CONVERGING_TRIANGLE'
  | 'NONE';

export interface PatternKlineBar {
  date?: string;
  open?: number;
  close?: number;
  high?: number;
  low?: number;
  volume?: number;
}

export interface ChipProxyInput {
  profitRatio: number;
  concentration90: number;
  peakPrice: number;
  avgCost: number;
}

export interface DimensionSignal {
  /** true=命中；false=未命中；null=数据不支持，无法判定 */
  hit: boolean | null;
  evidence: string;
}

export interface RiskFlag {
  code: string;
  message: string;
}

export interface BreakdownAssessment {
  isBreakdown: boolean;
  fakeBreakdown: boolean;
  level: 'none' | 'short' | 'mid' | 'long';
  supportPrice: number | null;
  supportLostPct: number;
  daysWithoutRecovery: number;
  volumeConfirmed: boolean;
  evidence: string[];
}

/** 斐波那契输入（直接透传 calcFibonacciLevels 的结果） */
export interface FibInput {
  swingHigh: number;
  swingLow: number;
  levels: Array<{ ratio: number; price: number }>;
}

/** 关键价位（破位价 + 压力线候选） */
export interface LevelAssessment {
  /** 支撑位（近20日最低） */
  supportPrice: number | null;
  /** 破位价：跌破该价视为有效破位（支撑 × (1-3%)） */
  breakLine: number | null;
  /** 最近一条压力线（高于现价且最近） */
  resistancePrice: number | null;
  /** 压力线来源（如 近20日高点 / MA60 / 斐波那契61.8%回撤） */
  resistanceSource: string | null;
  /** 现价距破位价百分比（正=还有空间） */
  distanceToBreakPct: number | null;
  /** 现价距最近压力线百分比 */
  distanceToResistancePct: number | null;
  /** 前 3 条压力候选（升序） */
  candidates: Array<{ price: number; source: string }>;
}

export interface TechPatternAssessment {
  verdict: string;
  confidence: number;
  stage: string | null;
  stageLabel: string | null;
  stageReasons: string[];
  structure: {
    key: WashoutStructureKey;
    label: string;
    confidence: number;
    evidence: string[];
  };
  breakdown: BreakdownAssessment;
  /** 破位价与压力线（页面展示用） */
  levels: LevelAssessment;
  washoutEnd: {
    volume: DimensionSignal;
    price: DimensionSignal;
    ma: DimensionSignal;
    chip: DimensionSignal;
    market: DimensionSignal;
  };
  washoutEndHitCount: number;
  metrics: Record<string, number | null>;
  thresholds: typeof TECH_PATTERN_THRESHOLDS;
  riskFlags: RiskFlag[];
}

/** 规则阈值（集中管理，便于按回测结果调整） */
export const TECH_PATTERN_THRESHOLDS = {
  /** 箱体：近 20 日振幅上限 */
  BOX_AMPLITUDE_MAX: 0.1,
  /** 箱体：近 5 日量比上限（缩量） */
  BOX_VOLUME_SHRINK_MAX: 0.8,
  /** 回调幅度区间（下降三角） */
  PULLBACK_MIN: 0.1,
  PULLBACK_MAX: 0.15,
  /** 回调不超过前期涨幅的 1/2 */
  RETRACE_HALF: 0.5,
  /** 收敛：近 20 日振幅 / 前 20 日振幅 上限 */
  CONVERGE_RATIO_MAX: 0.6,
  /** 上升三角：压力位允许偏差 */
  ASC_PRESSURE_TOLERANCE: 0.02,
  /** 有效破位：收盘跌破支撑的幅度 */
  SUPPORT_BREAK_PCT: 0.03,
  /** 有效破位：连续未收回天数 */
  RECOVERY_DAYS: 2,
  /** 放量确认：近 5 日量比下限 */
  BREAK_VOLUME_RATIO_MIN: 1.3,
  /** 地量：近期量比上限 */
  GROUND_VOLUME_RATIO: 0.5,
  /** 洗盘结束放量：当日量 / 近 5 日均量 下限 */
  BREAKOUT_VOLUME_RATIO: 1.5,
  /** 均线缠绕：MA5/10/20 极差 / 收盘价 上限 */
  MA_CLUSTER_PCT: 0.02,
  /** 筹码集中：90% 成本区间宽度 / 现价 上限（%） */
  CHIP_CONCENTRATION_MAX: 30,
  /** 筹码获利比例下限（底仓锁定） */
  CHIP_PROFIT_MIN: 60,
  /** 洗盘时间窗口：超过该天数未反弹视为洗盘失败 */
  WASHOUT_MAX_DAYS: 7,
} as const;

const STRUCTURE_LABELS: Record<WashoutStructureKey, string> = {
  BOX: '箱体洗盘',
  DESCENDING_TRIANGLE: '下降三角形洗盘',
  ASCENDING_TRIANGLE: '上升三角形洗盘',
  CONVERGING_TRIANGLE: '收敛三角形洗盘',
  NONE: '未识别明确洗盘结构',
};

const STAGE_LABELS: Record<string, string> = {
  BUILD: '建仓',
  PUMP: '拉升',
  WASH: '洗盘',
  BREAK: '破位',
  EXIT: '出货',
  WATCH: '观望',
};

function toNum(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value: number, digits = 3): number {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
}

function avg(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function lastValid(series?: Array<number | null>): number | null {
  if (!Array.isArray(series)) return null;
  for (let i = series.length - 1; i >= 0; i -= 1) {
    const v = series[i];
    if (v != null && Number.isFinite(v)) return v;
  }
  return null;
}

/** 取序列指定下标的有效值（用于斜率/前值比较） */
function valueAt(series: Array<number | null> | undefined, index: number): number | null {
  if (!Array.isArray(series) || index < 0 || index >= series.length) return null;
  const v = series[index];
  return v != null && Number.isFinite(v) ? v : null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(0.95, Math.max(0, value));
}

export interface AssessPatternInput {
  patternType: PatternType;
  klines: PatternKlineBar[];
  maSeries: Record<string, Array<number | null>>;
  macd: { dif: Array<number | null>; dea: Array<number | null>; macd: Array<number | null> };
  boll: { mid: Array<number | null>; upper: Array<number | null>; lower: Array<number | null> };
  chip: ChipProxyInput | null;
  chipStage: string | null;
  chipStageReasons: string[];
  /** 斐波那契回撤（压力/支撑候选）；缺失时传 null */
  fib?: FibInput | null;
}

/** 识别四种洗盘结构（按优先级：箱体 > 收敛 > 上升三角 > 下降三角） */
function detectStructure(
  klines: PatternKlineBar[],
  metrics: Record<string, number | null>,
): TechPatternAssessment['structure'] {
  const T = TECH_PATTERN_THRESHOLDS;
  const n = klines.length;
  const amplitude20 = metrics.amplitude20;
  const prevAmplitude20 = metrics.prevAmplitude20;
  const volRatio5 = metrics.volumeRatio5 ?? 1;
  const pullbackPct = metrics.pullbackPct ?? 0;
  const retrace = metrics.retraceOfAdvance ?? 0;
  const close = metrics.close ?? 0;
  const high20 = metrics.high20 ?? 0;
  const low20 = metrics.low20 ?? 0;
  const prevHigh20 = metrics.prevHigh20 ?? 0;
  const prevLow20 = metrics.prevLow20 ?? 0;

  if (n < 25 || !high20 || !low20) {
    return { key: 'NONE', label: STRUCTURE_LABELS.NONE, confidence: 0, evidence: ['日K不足 25 根，无法识别结构'] };
  }

  // 箱体：窄幅震荡（振幅 ≤10%）+ 明显缩量 + 未跌破箱底
  if (
    amplitude20 != null
    && amplitude20 <= T.BOX_AMPLITUDE_MAX
    && volRatio5 < T.BOX_VOLUME_SHRINK_MAX
    && close >= low20 * 0.995
  ) {
    return {
      key: 'BOX',
      label: STRUCTURE_LABELS.BOX,
      confidence: clamp01(0.7 + (T.BOX_VOLUME_SHRINK_MAX - volRatio5) * 0.3),
      evidence: [
        `近20日振幅 ${(amplitude20 * 100).toFixed(2)}% ≤ ${(T.BOX_AMPLITUDE_MAX * 100).toFixed(0)}%`,
        `近5日量比 ${volRatio5.toFixed(2)} < ${T.BOX_VOLUME_SHRINK_MAX}`,
        `收盘价 ${close.toFixed(2)} 未跌破箱底 ${low20.toFixed(2)}`,
      ],
    };
  }

  // 收敛三角：波动幅度逐步收窄
  if (
    amplitude20 != null
    && prevAmplitude20 != null
    && prevAmplitude20 > 0
    && amplitude20 / prevAmplitude20 <= T.CONVERGE_RATIO_MAX
  ) {
    return {
      key: 'CONVERGING_TRIANGLE',
      label: STRUCTURE_LABELS.CONVERGING_TRIANGLE,
      confidence: clamp01(0.55 + (T.CONVERGE_RATIO_MAX - amplitude20 / prevAmplitude20) * 0.3),
      evidence: [
        `近20日振幅 ${(amplitude20 * 100).toFixed(2)}% / 前20日振幅 ${(prevAmplitude20 * 100).toFixed(2)}% = ${(amplitude20 / prevAmplitude20).toFixed(2)}`,
        `阈值 ≤ ${T.CONVERGE_RATIO_MAX}`,
      ],
    };
  }

  // 上升三角：上方压力固定 + 底部重心抬高 + 量能温和放大
  if (
    prevHigh20 > 0
    && Math.abs(high20 - prevHigh20) / prevHigh20 <= T.ASC_PRESSURE_TOLERANCE
    && prevLow20 > 0
    && low20 > prevLow20 * 1.01
    && volRatio5 >= 1
  ) {
    return {
      key: 'ASCENDING_TRIANGLE',
      label: STRUCTURE_LABELS.ASCENDING_TRIANGLE,
      confidence: clamp01(0.6 + Math.min(0.2, (low20 / prevLow20 - 1) * 5)),
      evidence: [
        `压力位 ${high20.toFixed(2)} 与前20日高点 ${prevHigh20.toFixed(2)} 基本重合`,
        `低点由 ${prevLow20.toFixed(2)} 抬高至 ${low20.toFixed(2)}`,
        `近5日量比 ${volRatio5.toFixed(2)} ≥ 1（温和放量）`,
      ],
    };
  }

  // 下降三角：回调 10%-15% + 不破前涨幅 1/2 + 缩量
  if (
    pullbackPct >= T.PULLBACK_MIN
    && pullbackPct <= T.PULLBACK_MAX
    && retrace <= T.RETRACE_HALF
    && volRatio5 < 0.9
  ) {
    return {
      key: 'DESCENDING_TRIANGLE',
      label: STRUCTURE_LABELS.DESCENDING_TRIANGLE,
      confidence: clamp01(0.55 + (T.RETRACE_HALF - retrace) * 0.3),
      evidence: [
        `自近20日高点回调 ${(pullbackPct * 100).toFixed(2)}%（区间 ${T.PULLBACK_MIN * 100}-${T.PULLBACK_MAX * 100}%）`,
        `回撤仅为前期涨幅的 ${(retrace * 100).toFixed(1)}%（≤ ${T.RETRACE_HALF * 100}%）`,
        `近5日量比 ${volRatio5.toFixed(2)} < 0.9（回调缩量）`,
      ],
    };
  }

  return {
    key: 'NONE',
    label: STRUCTURE_LABELS.NONE,
    confidence: 0,
    evidence: ['未同时满足四种洗盘结构的关键条件'],
  };
}

/** 判定破位有效性与级别 */
function evaluateBreakdown(
  klines: PatternKlineBar[],
  metrics: Record<string, number | null>,
): BreakdownAssessment {
  const T = TECH_PATTERN_THRESHOLDS;
  const n = klines.length;
  const close = metrics.close ?? 0;
  const support = metrics.low20 ?? null;
  const volRatio5 = metrics.volumeRatio5 ?? 1;
  const evidence: string[] = [];

  if (n === 0 || !support || !close) {
    return {
      isBreakdown: false,
      fakeBreakdown: false,
      level: 'none',
      supportPrice: support,
      supportLostPct: 0,
      daysWithoutRecovery: 0,
      volumeConfirmed: false,
      evidence: ['日K为空，无法判定破位'],
    };
  }

  const breakLine = support * (1 - T.SUPPORT_BREAK_PCT);
  let daysWithoutRecovery = 0;
  for (let i = n - 1; i >= 0; i -= 1) {
    const c = toNum(klines[i].close);
    if (c != null && c < breakLine) daysWithoutRecovery += 1;
    else break;
  }

  const volumeConfirmed = volRatio5 >= T.BREAK_VOLUME_RATIO_MIN;
  const supportLostPct = support > 0 ? ((support - close) / support) * 100 : 0;
  const isBreakdown = close < breakLine && daysWithoutRecovery >= T.RECOVERY_DAYS;

  // 假破位：近 5 日内曾跌破支撑、但当前收盘已收回支撑上方
  const recent = klines.slice(Math.max(0, n - 5));
  const dippedThenRecovered = recent.some((k) => {
    const c = toNum(k.close);
    return c != null && c < breakLine;
  }) && close >= support;
  const fakeBreakdown = dippedThenRecovered && !isBreakdown;

  // 均线级别：年线 > 半年线 > 生命线 > 短均线
  const ma5 = metrics.ma5;
  const ma10 = metrics.ma10;
  const ma60 = metrics.ma60;
  const ma250 = metrics.ma250;
  let level: BreakdownAssessment['level'] = 'none';
  if (ma250 != null && close < ma250) level = 'long';
  else if (ma60 != null && close < ma60) level = 'mid';
  else if ((ma5 != null && close < ma5) || (ma10 != null && close < ma10)) level = 'short';

  evidence.push(`支撑位（近20日最低）${support.toFixed(2)}，有效破位线 ${breakLine.toFixed(2)}`);
  evidence.push(`收盘 ${close.toFixed(2)}，跌破支撑 ${supportLostPct.toFixed(2)}%`);
  evidence.push(`连续未收回 ${daysWithoutRecovery} 个交易日（阈值 ${T.RECOVERY_DAYS} 日）`);
  evidence.push(`近5日量比 ${volRatio5.toFixed(2)}，${volumeConfirmed ? '放量' : '未放量'}`);
  if (fakeBreakdown) evidence.push('近 5 日曾假破位后收回支撑上方');

  return {
    isBreakdown,
    fakeBreakdown,
    level,
    supportPrice: round(support),
    supportLostPct: round(supportLostPct),
    daysWithoutRecovery,
    volumeConfirmed,
    evidence,
  };
}

/** 判定洗盘结束五维信号 */
function evaluateWashoutEnd(
  klines: PatternKlineBar[],
  metrics: Record<string, number | null>,
  chip: ChipProxyInput | null,
  chipStage: string | null,
): TechPatternAssessment['washoutEnd'] {
  const T = TECH_PATTERN_THRESHOLDS;
  const n = klines.length;
  const close = metrics.close ?? 0;
  const ma5 = metrics.ma5;
  const ma10 = metrics.ma10;
  const ma20 = metrics.ma20;
  const volRatio5 = metrics.volumeRatio5 ?? 1;
  const support = metrics.low20 ?? 0;
  const prevLow20 = metrics.prevLow20 ?? 0;

  // 量能：先地量、后放量阳线
  let volume: DimensionSignal = { hit: false, evidence: '日K不足，无法判定量能' };
  if (n >= 10) {
    const volumeAvg20 = avg(klines.slice(Math.max(0, n - 20)).map((k) => toNum(k.volume) ?? 0));
    const recentRatios: number[] = [];
    for (let i = Math.max(0, n - 10); i < n - 1; i += 1) {
      const v = toNum(klines[i].volume) ?? 0;
      recentRatios.push(volumeAvg20 > 0 ? v / volumeAvg20 : 0);
    }
    const groundRatio = recentRatios.length ? Math.min(...recentRatios) : 1;
    const today = klines[n - 1];
    const todayVol = toNum(today.volume) ?? 0;
    const avg5Vol = avg(klines.slice(Math.max(0, n - 5)).map((k) => toNum(k.volume) ?? 0));
    const todayOpen = toNum(today.open) ?? 0;
    const breakout = avg5Vol > 0 && todayVol / avg5Vol >= T.BREAKOUT_VOLUME_RATIO && close > todayOpen;
    const ground = groundRatio <= T.GROUND_VOLUME_RATIO;
    volume = {
      hit: breakout && ground,
      evidence: `近期最低量比 ${groundRatio.toFixed(2)}，当日量/5日均量 ${avg5Vol > 0 ? (todayVol / avg5Vol).toFixed(2) : '-'}，${breakout ? '出现放量阳线' : '未见放量阳线'}`,
    };
  }

  // 价格：低点抬高或守住支撑
  const price: DimensionSignal = {
    hit: prevLow20 > 0
      ? lowRaised(metrics)
      : (support > 0 && close >= support),
    evidence: prevLow20 > 0
      ? `近20日低点 ${support.toFixed(2)} 对比前20日低点 ${prevLow20.toFixed(2)}`
      : `收盘 ${close.toFixed(2)} 对比支撑 ${support.toFixed(2)}`,
  };

  // 均线：缠绕后向上发散
  let ma: DimensionSignal = { hit: false, evidence: '均线数据不足' };
  if (ma5 != null && ma10 != null && ma20 != null && close > 0) {
    const spread = (Math.max(ma5, ma10, ma20) - Math.min(ma5, ma10, ma20)) / close;
    const clustered = spread <= T.MA_CLUSTER_PCT;
    const bullish = ma5 > ma10 && close > ma5;
    ma = {
      hit: clustered && bullish,
      evidence: `MA5/10/20 极差占现价 ${(spread * 100).toFixed(2)}%，${clustered ? '处于缠绕' : '未缠绕'}；${bullish ? 'MA5>MA10 且收盘站上 MA5' : '未形成多头发散'}`,
    };
  }

  // 筹码（代理口径）：获利盘充足 + 集中度收敛 + 阶段为洗盘/拉升
  let chipSignal: DimensionSignal = {
    hit: null,
    evidence: '流通股本或日K不足，筹码代理指标不可用',
  };
  if (chip) {
    const stageOk = chipStage === 'WASH' || chipStage === 'PUMP';
    const hit = chip.profitRatio >= T.CHIP_PROFIT_MIN
      && chip.concentration90 <= T.CHIP_CONCENTRATION_MAX
      && stageOk;
    chipSignal = {
      hit,
      evidence: `获利比例 ${chip.profitRatio}%，90%成本集中度 ${chip.concentration90}%，阶段 ${chipStage ?? '-'}（代理口径）`,
    };
  }

  // 盘面：需要大盘/板块同步数据，本期不判定（禁止编造）
  const market: DimensionSignal = {
    hit: null,
    evidence: '缺少大盘/板块同步行情，盘面抗跌维度本期不判定',
  };

  return { volume, price, ma, chip: chipSignal, market };
}

/** 低点是否抬高 */
function lowRaised(metrics: Record<string, number | null>): boolean {
  const low20 = metrics.low20 ?? 0;
  const prevLow20 = metrics.prevLow20 ?? 0;
  return prevLow20 > 0 && low20 > prevLow20;
}

/** 计算风险提示 */
function buildRiskFlags(
  klines: PatternKlineBar[],
  metrics: Record<string, number | null>,
  breakdown: BreakdownAssessment,
  washoutEnd: TechPatternAssessment['washoutEnd'],
  chipStage: string | null,
): RiskFlag[] {
  const T = TECH_PATTERN_THRESHOLDS;
  const flags: RiskFlag[] = [];
  const n = klines.length;
  const close = metrics.close ?? 0;

  // 洗盘时间窗口：回调后天数
  if (n >= 20) {
    const window = klines.slice(Math.max(0, n - 20));
    let highIdx = 0;
    let high = -Infinity;
    window.forEach((k, index) => {
      const h = toNum(k.high) ?? 0;
      if (h > high) {
        high = h;
        highIdx = index;
      }
    });
    const daysSinceHigh = window.length - 1 - highIdx;
    const pullback = high > 0 ? (high - close) / high : 0;
    if (pullback > 0.05 && daysSinceHigh > T.WASHOUT_MAX_DAYS) {
      flags.push({
        code: 'WASHOUT_TOO_LONG',
        message: `回调已持续 ${daysSinceHigh} 个交易日（>${T.WASHOUT_MAX_DAYS}），洗盘可能失败或主力出逃`,
      });
    }
  }

  const hits = [washoutEnd.volume, washoutEnd.price, washoutEnd.ma, washoutEnd.chip]
    .filter((item) => item.hit === true).length;
  if (hits === 1) {
    flags.push({ code: 'SINGLE_SIGNAL', message: '洗盘结束仅命中 1 个维度，单一信号可靠性低，需多信号共振' });
  }

  if (chipStage === 'EXIT') {
    flags.push({ code: 'HIGH_POS_DISTRIBUTION', message: '筹码阶段判定为出货，优先防范真破位风险' });
  }

  if (breakdown.isBreakdown && breakdown.volumeConfirmed) {
    flags.push({ code: 'VOLUME_BREAKDOWN', message: '放量跌破关键支撑且多日未收回，按真破位处理' });
  }

  const ma60 = metrics.ma60;
  if (ma60 != null && close > 0 && close < ma60) {
    flags.push({ code: 'BELOW_MA60', message: '收盘位于 60 日均线下方，中期趋势走弱' });
  }

  return flags;
}

/**
 * 组装关键价位：破位价 + 压力线候选
 *
 * 压力候选来自「近20日高点 / BOLL上轨 / MA20/60/120/250 / 斐波那契回撤位」，
 * 只保留高于现价 0.1% 以上的，按价格升序去重后取前 3，避免单一指标失真。
 */
function buildLevels(metrics: Record<string, number | null>, fib: FibInput | null | undefined): LevelAssessment {
  const T = TECH_PATTERN_THRESHOLDS;
  const close = metrics.close ?? 0;
  const support = metrics.low20 ?? null;
  const breakLine = support != null && support > 0
    ? round(support * (1 - T.SUPPORT_BREAK_PCT), 3)
    : null;

  const raw: Array<{ price: number; source: string }> = [];
  const push = (price: number | null | undefined, source: string) => {
    if (price == null || !Number.isFinite(price) || price <= 0) return;
    if (close > 0 && price <= close * 1.001) return;
    raw.push({ price: round(price, 3), source });
  };
  push(metrics.high20, '近20日高点');
  push(metrics.bollUpper, 'BOLL上轨');
  push(metrics.ma20, 'MA20');
  push(metrics.ma60, 'MA60');
  push(metrics.ma120, 'MA120');
  push(metrics.ma250, 'MA250');
  if (fib && Array.isArray(fib.levels)) {
    for (const level of fib.levels) {
      push(level?.price, `斐波那契${(Number(level?.ratio ?? 0) * 100).toFixed(1)}%回撤`);
    }
  }

  // 同价位去重（保留先出现的来源），升序取前 3
  const seen = new Set<number>();
  const candidates = raw
    .sort((a, b) => a.price - b.price)
    .filter((item) => {
      const key = Math.round(item.price * 100);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 3);

  const resistancePrice = candidates[0]?.price ?? null;
  return {
    supportPrice: support != null ? round(support, 3) : null,
    breakLine,
    resistancePrice,
    resistanceSource: candidates[0]?.source ?? null,
    distanceToBreakPct: breakLine != null && close > 0 ? round(((close - breakLine) / close) * 100, 2) : null,
    distanceToResistancePct: resistancePrice != null && close > 0
      ? round(((resistancePrice - close) / close) * 100, 2)
      : null,
    candidates,
  };
}

/**
 * 综合判定入口（纯函数）
 * @returns 权威判定结构；数据不足时返回 INSUFFICIENT_DATA，不抛异常
 */
export function assessTechPattern(input: AssessPatternInput): TechPatternAssessment {
  const klines = Array.isArray(input.klines) ? input.klines : [];
  const n = klines.length;
  const closes = klines.map((k) => toNum(k.close) ?? 0);
  const close = n ? closes[n - 1] : 0;

  const last20 = klines.slice(Math.max(0, n - 20));
  const prev20 = klines.slice(Math.max(0, n - 40), Math.max(0, n - 20));
  const high20 = last20.length ? Math.max(...last20.map((k) => toNum(k.high) ?? 0)) : null;
  const low20 = last20.length ? Math.min(...last20.map((k) => toNum(k.low) ?? 1e12)) : null;
  const prevHigh20 = prev20.length ? Math.max(...prev20.map((k) => toNum(k.high) ?? 0)) : null;
  const prevLow20 = prev20.length ? Math.min(...prev20.map((k) => toNum(k.low) ?? 1e12)) : null;

  const amplitude20 = high20 && low20 && low20 > 0 ? (high20 - low20) / low20 : null;
  const prevAmplitude20 = prevHigh20 && prevLow20 && prevLow20 > 0 ? (prevHigh20 - prevLow20) / prevLow20 : null;

  const vol5 = klines.slice(Math.max(0, n - 5)).map((k) => toNum(k.volume) ?? 0);
  const volPrev = klines.slice(Math.max(0, n - 25), Math.max(0, n - 5)).map((k) => toNum(k.volume) ?? 0);
  const volAll = klines.map((k) => toNum(k.volume) ?? 0);
  const vol20 = klines.slice(Math.max(0, n - 20)).map((k) => toNum(k.volume) ?? 0);
  const volumeRatio5 = avg(volPrev) > 0 ? avg(vol5) / avg(volPrev) : 1;
  const volumeRatio20 = avg(volAll) > 0 ? avg(vol20) / avg(volAll) : 1;

  const pullbackPct = high20 && high20 > 0 ? (high20 - close) / high20 : 0;
  const priorLow = n >= 20 ? Math.min(...klines.slice(0, Math.max(0, n - 20)).map((k) => toNum(k.low) ?? 1e12)) : null;
  const advance = high20 != null && priorLow != null ? high20 - priorLow : 0;
  const retraceOfAdvance = advance > 0 ? (high20! - close) / advance : 0;

  const index = n - 1;
  const metrics: Record<string, number | null> = {
    close: n ? round(close) : null,
    ma5: lastValid(input.maSeries['5']),
    ma10: lastValid(input.maSeries['10']),
    ma20: lastValid(input.maSeries['20']),
    ma60: lastValid(input.maSeries['60']),
    ma120: lastValid(input.maSeries['120']),
    ma250: lastValid(input.maSeries['250']),
    high20: high20 != null ? round(high20) : null,
    low20: low20 != null && low20 < 1e12 ? round(low20) : null,
    prevHigh20: prevHigh20 != null ? round(prevHigh20) : null,
    prevLow20: prevLow20 != null && prevLow20 < 1e12 ? round(prevLow20) : null,
    amplitude20: amplitude20 != null ? round(amplitude20, 4) : null,
    prevAmplitude20: prevAmplitude20 != null ? round(prevAmplitude20, 4) : null,
    volumeRatio5: round(volumeRatio5, 4),
    volumeRatio20: round(volumeRatio20, 4),
    pullbackPct: round(pullbackPct, 4),
    retraceOfAdvance: round(retraceOfAdvance, 4),
    macdDif: lastValid(input.macd?.dif),
    macdDea: lastValid(input.macd?.dea),
    bollUpper: lastValid(input.boll?.upper),
    bollMid: lastValid(input.boll?.mid),
    bollLower: lastValid(input.boll?.lower),
    profitRatio: input.chip?.profitRatio ?? null,
    concentration90: input.chip?.concentration90 ?? null,
    peakPrice: input.chip?.peakPrice ?? null,
    avgCost: input.chip?.avgCost ?? null,
    ma10Prev: valueAt(input.maSeries['10'], index - 1),
    ma60Prev: valueAt(input.maSeries['60'], index - 10),
  };

  // 数据不足：不做结论性判断
  if (n < 30) {
    return {
      verdict: 'INSUFFICIENT_DATA',
      confidence: 0,
      stage: input.chipStage,
      stageLabel: input.chipStage ? STAGE_LABELS[input.chipStage] ?? input.chipStage : null,
      stageReasons: [],
      structure: { key: 'NONE', label: STRUCTURE_LABELS.NONE, confidence: 0, evidence: ['日K不足 30 根'] },
      breakdown: {
        isBreakdown: false,
        fakeBreakdown: false,
        level: 'none',
        supportPrice: null,
        supportLostPct: 0,
        daysWithoutRecovery: 0,
        volumeConfirmed: false,
        evidence: ['日K不足 30 根，无法判定破位'],
      },
      levels: buildLevels(metrics, input.fib),
      washoutEnd: {
        volume: { hit: null, evidence: '日K不足' },
        price: { hit: null, evidence: '日K不足' },
        ma: { hit: null, evidence: '日K不足' },
        chip: { hit: null, evidence: '日K不足' },
        market: { hit: null, evidence: '缺少大盘/板块同步行情' },
      },
      washoutEndHitCount: 0,
      metrics,
      thresholds: TECH_PATTERN_THRESHOLDS,
      riskFlags: [{ code: 'INSUFFICIENT_DATA', message: '日K不足 30 根，仅返回指标快照，不给出洗盘/破位结论' }],
    };
  }

  const structure = detectStructure(klines, metrics);
  const breakdown = evaluateBreakdown(klines, metrics);
  const washoutEnd = evaluateWashoutEnd(klines, metrics, input.chip, input.chipStage);
  const riskFlags = buildRiskFlags(klines, metrics, breakdown, washoutEnd, input.chipStage);
  const washoutEndHitCount = [washoutEnd.volume, washoutEnd.price, washoutEnd.ma, washoutEnd.chip]
    .filter((item) => item.hit === true).length;

  // 结论优先级：破位 > 洗盘结束 > 洗盘结构 > 出货风险 > 无明确形态
  let verdict = 'NO_CLEAR_PATTERN';
  if (breakdown.isBreakdown) verdict = 'BREAKDOWN_CONFIRMED';
  else if (breakdown.fakeBreakdown) verdict = 'FAKE_BREAKDOWN';
  else if (washoutEndHitCount >= 3) verdict = 'WASHOUT_END_CONFIRMED';
  else if (structure.key !== 'NONE') verdict = `WASHOUT_${structure.key}`;
  else if (input.chipStage === 'EXIT') verdict = 'DISTRIBUTION_RISK';

  let confidence = structure.confidence;
  if (input.chipStage === 'WASH') confidence += 0.1;
  if (washoutEndHitCount >= 3) confidence += 0.1;
  if (breakdown.isBreakdown) confidence = Math.max(confidence, breakdown.volumeConfirmed ? 0.85 : 0.7);
  if (breakdown.fakeBreakdown) confidence = Math.max(confidence, 0.6);
  if (verdict === 'NO_CLEAR_PATTERN') confidence = Math.min(confidence, 0.4);

  return {
    verdict,
    confidence: round(clamp01(confidence), 2),
    stage: input.chipStage,
    stageLabel: input.chipStage ? STAGE_LABELS[input.chipStage] ?? input.chipStage : null,
    stageReasons: Array.isArray(input.chipStageReasons) ? input.chipStageReasons.slice(0, 3) : [],
    structure,
    breakdown,
    levels: buildLevels(metrics, input.fib),
    washoutEnd,
    washoutEndHitCount,
    metrics,
    thresholds: TECH_PATTERN_THRESHOLDS,
    riskFlags,
  };
}

/** 归一化 patternType 入参 */
export function normalizePatternType(value: unknown): PatternType {
  const text = String(value ?? '').trim().toUpperCase();
  if (text === 'WASHOUT' || text === 'BREAKDOWN' || text === 'WASHOUT_END') return text;
  return 'AUTO';
}
