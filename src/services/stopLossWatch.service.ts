import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { watchlist } from '../db/schema.js';
import { dataFetch } from '../modules/data-fetch/index.js';
import { strategyIndicatorService } from '../modules/data-analysis/providers/strategyIndicator.provider.js';
import { WATCH_TAG_STOP_LOSS_BREAK } from '../constants/watchlistTag.js';
import { logger } from '../utils/logger.js';

/** 单只止损破位关注股的 38 战法复盘结果 */
export type StopLossWatchItem = {
  watchlistId: number;
  stockCode: string;
  stockName: string;
  latestPrice: number | null;
  ma3: number | null;
  ma8: number | null;
  diffPct: number | null;
  prevDiffPct: number | null;
  diffChange: '放大' | '缩小' | '持平' | null;
  cross: string | null;
  state: string | null;
  trendUp: boolean;
  reason: string;
};

/** 止损破位关注股 38 战法复盘整体结果 */
export type StopLossWatchAnalysis = {
  items: StopLossWatchItem[];
  trendUpCount: number;
  updatedAt: string;
};

/** 强制只计算 38 战法：不受用户在战法管理中的启停影响 */
const MA38_ONLY_METAS = [{ strategyKey: 'ma3ma8', strategyName: '38战法', description: null }];

/** 逐只拉日K的并发数（与首页战法回补口径一致，避免批量请求打爆数据源） */
const CONCURRENCY = 3;

/** K 线不足该数量时无法计算 MA8/38 战法 */
const MIN_KLINES = 20;

/**
 * 止损破位关注股 38 战法跟踪服务
 *
 * 数据流：
 *   1. 复盘创建时已把「现价 < 止损价」的股票写入 watchlist 并打 watch_tag=STOP_LOSS_BREAK；
 *   2. 进入复盘环节3时调用 analyze()，逐只计算后端权威 38 战法信号（MA3/MA8/相差/金叉）；
 *   3. 趋势向上 = MA3 > MA8 且（相差较昨日扩大 或 出现金叉）。
 */
class StopLossWatchService {
  /**
   * 分析当前用户全部「止损破位」关注股
   * @param userId 用户ID
   */
  async analyze(userId: number): Promise<StopLossWatchAnalysis> {
    const db = getDb();
    const rows = await db
      .select()
      .from(watchlist)
      .where(and(
        eq(watchlist.userId, userId),
        eq(watchlist.watchTag, WATCH_TAG_STOP_LOSS_BREAK),
        isNull(watchlist.deletedAt),
      ));

    // 先按库表顺序铺空结果，工作线程按下标回填，保证返回顺序稳定
    const items: StopLossWatchItem[] = rows.map((row) => this.emptyItem(row));

    let cursor = 0;
    const worker = async () => {
      while (true) {
        const index = cursor++;
        if (index >= rows.length) return;
        try {
          items[index] = await this.analyzeOne(userId, rows[index]);
        } catch (error: any) {
          logger.warn(
            `止损破位 38 战法分析失败: userId=${userId}, ${rows[index].stockCode}, error=${error?.message || error}`
          );
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, rows.length) }, () => worker()),
    );

    return {
      items,
      trendUpCount: items.filter((it) => it.trendUp).length,
      updatedAt: new Date().toISOString(),
    };
  }

  /** 空结果（数据不足/失败时兜底，前端仍能看到该股票与标识） */
  private emptyItem(row: typeof watchlist.$inferSelect): StopLossWatchItem {
    return {
      watchlistId: Number(row.id),
      stockCode: row.stockCode,
      stockName: row.stockName,
      latestPrice: null,
      ma3: null,
      ma8: null,
      diffPct: null,
      prevDiffPct: null,
      diffChange: null,
      cross: null,
      state: null,
      trendUp: false,
      reason: '38战法数据不足（K线不足20根）',
    };
  }

  /** 单只股票：拉日K → 权威 38 信号 → 相差历史持久化 → 趋势向上判定 */
  private async analyzeOne(userId: number, row: typeof watchlist.$inferSelect): Promise<StopLossWatchItem> {
    const code = String(row.stockCode || '').trim();
    const base = this.emptyItem(row);
    if (!code) return base;

    const res = await dataFetch.kline.getDaily({ code, limit: 120 });
    const klines = res.success && Array.isArray(res.data) ? res.data : [];
    if (klines.length < MIN_KLINES) return base;

    const { signals } = await strategyIndicatorService.buildStrategyAuthorityBlock(
      code,
      userId,
      {},
      MA38_ONLY_METAS,
      klines,
    );
    if (!signals) return base;

    // 持久化当日相差值，并就地回写 prevDiffPct/diffChange（放大/缩小/持平）
    const tradeDate = String(klines[klines.length - 1]?.date || '') || '';
    if (tradeDate) {
      await strategyIndicatorService.persistMaDiffHistory(userId, code, row.stockName, tradeDate, signals);
    }

    const ma3 = this.toNumber(signals.ma3);
    const ma8 = this.toNumber(signals.ma8);
    const diffPct = this.toNumber(signals.diffPct);
    const cross = signals.ma3Ma8Cross || null;
    const state = signals.ma3Ma8State || null;
    const diffChange = signals.diffChange || null;

    // 趋势向上：多头排列 + 趋势增强（相差较昨日扩大 或 出现金叉）
    const trendUp = ma3 != null && ma8 != null && ma3 > ma8
      && (diffChange === '放大' || String(cross || '').includes('金叉'));

    return {
      watchlistId: Number(row.id),
      stockCode: code,
      stockName: row.stockName,
      latestPrice: this.toNumber(signals.close),
      ma3,
      ma8,
      diffPct,
      prevDiffPct: this.toNumber(signals.prevDiffPct),
      diffChange,
      cross,
      state,
      trendUp,
      reason: this.buildReason(trendUp, { ma3, ma8, diffPct, cross, state, diffChange }),
    };
  }

  /** 生成趋势说明文案（前端直接展示） */
  private buildReason(
    trendUp: boolean,
    s: {
      ma3: number | null;
      ma8: number | null;
      diffPct: number | null;
      cross: string | null;
      state: string | null;
      diffChange: StopLossWatchItem['diffChange'];
    },
  ): string {
    if (s.ma3 == null || s.ma8 == null) return '38战法数据不足（K线不足20根）';

    if (trendUp) {
      const parts = ['MA3 在 MA8 上方'];
      if (s.diffChange === '放大' && s.diffPct != null) {
        parts.push(`相差扩大至 ${s.diffPct.toFixed(2)}%`);
      }
      if (String(s.cross || '').includes('金叉')) parts.push('出现金叉');
      return parts.join('，');
    }

    const parts: string[] = [];
    if (s.state) parts.push(s.state);
    else parts.push(s.ma3 > s.ma8 ? 'MA3 在 MA8 上方' : s.ma3 < s.ma8 ? 'MA3 在 MA8 下方' : 'MA3 与 MA8 粘合');
    if (s.diffPct != null) parts.push(`相差 ${s.diffPct.toFixed(2)}%`);
    if (s.cross) parts.push(s.cross);
    return parts.join('，');
  }

  /** 数值收敛：非法/空返回 null */
  private toNumber(value: unknown): number | null {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
}

export const stopLossWatchService = new StopLossWatchService();
