import { watchlistService } from '../../../../services/watchlist.service.js';
import { stockDailyBarService } from '../../../../services/stockDailyBar.service.js';
import { getReviewPeriodRange, type ReviewPeriod } from '../../../../utils/tradingDays.js';
import { logger } from '../../../../utils/logger.js';

/**
 * 统一复盘内容 B：自选关注池个股区间收益/波动统计。
 *
 * 周/月共用同一套算法（区间收益率 / 日收益标准差 / 最大回撤），仅交易日窗口不同，
 * 杜绝统计口径差异。数据源：watchlist（WATCHING）+ stock_daily_bars 日K缓存。
 * 纯计算 + 读库，不写库；落库与提示词组装留在 service 层。
 */

export interface WatchlistStockStat {
  code: string;
  name: string;
  /** 区间收益率（end/start - 1），缺数据为 null */
  periodReturn: number | null;
  /** 波动率：日收益率样本标准差，缺数据为 null */
  volatility: number | null;
  /** 最大回撤（峰值到谷值最大跌幅，0~1），缺数据为 null */
  maxDrawdown: number | null;
  startPrice: number | null;
  endPrice: number | null;
  /** 窗口内有效交易日数 */
  tradingDays: number;
}

export interface WatchlistPeriodStats {
  period: ReviewPeriod;
  start: string;
  end: string;
  stocks: WatchlistStockStat[];
  /** 池内平均区间收益率（有效样本均值），无样本为 null */
  avgReturn: number | null;
}

/** 样本标准差（n-1），不足 2 个样本返回 null */
function stdDev(values: number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/** 最大回撤：遍历收盘价维护历史峰值，取最大 (peak-close)/peak */
function maxDrawdown(closes: number[]): number | null {
  if (closes.length < 2) return null;
  let peak = closes[0];
  let mdd = 0;
  for (const c of closes) {
    if (c > peak) peak = c;
    const dd = peak > 0 ? (peak - c) / peak : 0;
    if (dd > mdd) mdd = dd;
  }
  return mdd;
}

function emptyStat(code: string, name: string): WatchlistStockStat {
  return { code, name, periodReturn: null, volatility: null, maxDrawdown: null, startPrice: null, endPrice: null, tradingDays: 0 };
}

/** 计算某用户关注池在指定周期窗口的个股统计（周/月共用） */
export async function computeWatchlistPeriodStats(userId: number, period: ReviewPeriod): Promise<WatchlistPeriodStats> {
  const { start, end } = getReviewPeriodRange(period);
  const rows = await watchlistService.getList(userId, 'WATCHING');
  const stocks: WatchlistStockStat[] = [];

  for (const row of rows) {
    const code = String(row.stockCode || '').trim();
    const name = String(row.stockName || code).trim();
    if (!code) continue;
    try {
      // 取最近 70 根日K（覆盖月窗口约 22 个交易日 + 缓冲），再按窗口过滤
      const bars = await stockDailyBarService.getRecentBars(code, 70);
      const closes = bars
        .filter((b) => b.date >= start && b.date <= end)
        .map((b) => Number(b.close))
        .filter((c) => Number.isFinite(c) && c > 0);
      if (closes.length < 2) {
        const stat = emptyStat(code, name);
        stat.startPrice = closes[0] ?? null;
        stat.endPrice = closes[closes.length - 1] ?? null;
        stat.tradingDays = closes.length;
        stocks.push(stat);
        continue;
      }
      const dailyReturns: number[] = [];
      for (let i = 1; i < closes.length; i++) dailyReturns.push(closes[i] / closes[i - 1] - 1);
      stocks.push({
        code,
        name,
        periodReturn: closes[closes.length - 1] / closes[0] - 1,
        volatility: stdDev(dailyReturns),
        maxDrawdown: maxDrawdown(closes),
        startPrice: closes[0],
        endPrice: closes[closes.length - 1],
        tradingDays: closes.length,
      });
    } catch (error: any) {
      logger.warn(`watchlistPeriodStats 计算失败 code=${code}: ${error?.message || error}`);
      stocks.push(emptyStat(code, name));
    }
  }

  const validReturns = stocks.map((s) => s.periodReturn).filter((v): v is number => v != null);
  const avgReturn = validReturns.length ? validReturns.reduce((a, b) => a + b, 0) / validReturns.length : null;
  return { period, start, end, stocks, avgReturn };
}

/** 百分比格式化（null → 暂无法确认） */
function pct(v: number | null): string {
  return v == null ? '暂无法确认' : `${(v * 100).toFixed(2)}%`;
}

/** 格式化为「权威统计块」文本，注入复盘提示词（禁止编造，缺项如实标注） */
export function buildWatchlistStatsBlock(stats: WatchlistPeriodStats): string {
  const periodLabel = stats.period === 'week' ? '本周' : '本月';
  const lines: string[] = [
    `【自选关注池个股统计（${periodLabel}：${stats.start} ~ ${stats.end}，共 ${stats.stocks.length} 只）】`,
    '口径：区间收益率=期末收盘/期初收盘-1；波动率=日收益率样本标准差；最大回撤=峰值到谷值最大跌幅。数据来自本地日K缓存，缺数据如实标注，禁止编造。',
  ];
  if (!stats.stocks.length) {
    lines.push('（关注池为空，无个股统计）');
  } else {
    for (const s of stats.stocks) {
      lines.push(
        `- ${s.name}(${s.code})：区间收益 ${pct(s.periodReturn)}，波动率 ${pct(s.volatility)}，最大回撤 ${pct(s.maxDrawdown)}，期初价 ${s.startPrice ?? '—'} → 期末价 ${s.endPrice ?? '—'}（${s.tradingDays} 个交易日）`,
      );
    }
    lines.push(`池内平均区间收益：${pct(stats.avgReturn)}`);
  }
  return lines.join('\n');
}