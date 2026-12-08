/**
 * 关注股趋势筛选纯策略函数（不碰数据库，便于单测）
 *
 * 背景：关注股购入检查原先对全部 WATCHING 关注股逐只调用大模型，
 * 成本高且大部分标的当天没有趋势变化。这里把「换手率相对自身 20 日均值放大」
 * 与「属于近期热门板块」两条判定抽成纯函数，由刷新服务组合调用，
 * 避免 review.provider 继续膨胀，也方便探针脚本直接断言边界。
 */

/** 趋势组合判定模式：any=任一命中；all=同时命中 */
export type TrendMatchMode = 'any' | 'all';

/** 只依赖判定所需的最小日K结构（volume 单位：手，与 stock_daily_bars 一致） */
export interface TrendDailyBarLike {
  tradeDate?: string | null;
  volume?: number | null;
}

/** 热门板块结构（来自 sectorHeatService.getHeatMap） */
export interface HotSectorEntryLike {
  score: number;
}

/** 趋势判定入参 */
export interface TrendJudgeInput {
  /** 当日换手率（%） */
  turnoverRate: number | null;
  /** 近 20 日均换手率（%） */
  turnoverMa20: number | null;
  /** 换手率放大倍数阈值 */
  ratio: number;
  /** 个股所属板块名 */
  sectorNames: string[];
  /** 命中的热门板块名 */
  hotSectors: string[];
  /** 组合判定模式 */
  matchMode: TrendMatchMode;
}

/** 趋势判定结果 */
export interface TrendJudgeResult {
  isTrend: boolean;
  turnoverSurge: boolean;
  hotSectorHit: boolean;
  /** 命中原因（未命中为空数组） */
  reasons: string[];
}

/** 转有限数字；非法/空返回 null */
export function toFiniteNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 保留 2 位小数 */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 换手率（%）= 成交量（股） ÷ 流通股本（股） × 100
 * 任一输入非法返回 null，调用方据此降级为「换手率不可用」。
 */
export function calcTurnoverRate(volumeShares: unknown, floatShares: unknown): number | null {
  const volume = toFiniteNumber(volumeShares);
  const float = toFiniteNumber(floatShares);
  if (volume == null || float == null || volume <= 0 || float <= 0) return null;
  return round2((volume / float) * 100);
}

/**
 * 近 N 日（默认 20）均换手率（%）
 * - 日K volume 单位是「手」，先 ×100 转股；
 * - excludeDate 用于排除当日（当日用实时快照单独计算，避免与历史K重复计入）；
 * - 不足 N 根时用实际根数并标记 insufficient，调用方仍需给出可用均值。
 */
export function calcTurnoverMa20(
  bars: TrendDailyBarLike[],
  floatShares: unknown,
  excludeDate?: string | null,
  days = 20,
): { ma20: number | null; sampleCount: number; insufficient: boolean } {
  const float = toFiniteNumber(floatShares);
  const window = Math.max(1, Math.floor(Number(days) || 20));
  if (float == null || float <= 0) {
    return { ma20: null, sampleCount: 0, insufficient: true };
  }
  const usable = (Array.isArray(bars) ? bars : [])
    .filter((bar) => {
      if (!bar) return false;
      if (excludeDate && String(bar.tradeDate || '') === String(excludeDate)) return false;
      return toFiniteNumber(bar.volume) != null && Number(bar.volume) > 0;
    })
    .slice(-window);

  if (!usable.length) {
    return { ma20: null, sampleCount: 0, insufficient: true };
  }
  const sum = usable.reduce((acc, bar) => {
    const volumeShares = Number(bar.volume) * 100;
    return acc + (volumeShares / float) * 100;
  }, 0);
  return {
    ma20: round2(sum / usable.length),
    sampleCount: usable.length,
    insufficient: usable.length < window,
  };
}

/**
 * 取近期热门板块：按热度分降序、仅保留正分、截断前 topN。
 * 返回保持降序，便于调用方展示「最高热度分」。
 */
export function pickHotSectors(
  heatMap: Map<string, HotSectorEntryLike> | null | undefined,
  topN: unknown,
): Array<{ name: string; score: number }> {
  const limit = Math.max(1, Math.floor(Number(topN) || 10));
  if (!heatMap || typeof heatMap.forEach !== 'function') return [];
  const list: Array<{ name: string; score: number }> = [];
  heatMap.forEach((entry, name) => {
    const score = toFiniteNumber(entry?.score);
    if (!String(name || '').trim() || score == null || score <= 0) return;
    list.push({ name: String(name).trim(), score });
  });
  list.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return list.slice(0, limit);
}

/**
 * 趋势综合判定
 * - turnoverSurge：当日换手率 ≥ 20 日均值 × 倍数；
 * - hotSectorHit：所属板块命中近期热门板块；
 * - matchMode=any 任一命中即算趋势，all 需同时命中。
 */
export function judgeTrend(input: TrendJudgeInput): TrendJudgeResult {
  const rate = toFiniteNumber(input?.turnoverRate);
  const ma20 = toFiniteNumber(input?.turnoverMa20);
  const ratio = toFiniteNumber(input?.ratio);
  const ratioValue = ratio != null && ratio > 0 ? ratio : 1.5;

  const turnoverSurge = rate != null && ma20 != null && ma20 > 0 && rate >= ma20 * ratioValue;
  const hotSectors = Array.isArray(input?.hotSectors)
    ? input.hotSectors.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const hotSectorHit = hotSectors.length > 0;

  const isTrend = input?.matchMode === 'all'
    ? turnoverSurge && hotSectorHit
    : turnoverSurge || hotSectorHit;

  const reasons: string[] = [];
  if (isTrend) {
    if (turnoverSurge) {
      reasons.push(`换手率 ${rate}%（20日均 ${ma20}% × ${ratioValue}）`);
    }
    if (hotSectorHit) {
      reasons.push(`热门板块：${hotSectors.join('、')}`);
    }
  }
  return { isTrend, turnoverSurge, hotSectorHit, reasons };
}
