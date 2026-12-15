import { eq, sql, and, desc, asc, isNull, inArray, gt, lt } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { trades, stockPrices, holdingSnapshots, tradingRounds, stockPool, clearedHoldingsHistory, reviewHoldings, reviewRecords } from '../db/schema.js';
import { tradingRoundService } from './tradingRound.service.js';
import { stockPoolService } from './stockPool.service.js';
import type { HoldingView, HoldingDetail, SourceStatsItem, ReviewHoldingInfo } from '../types/index.js';
import { toBeijingIso } from '../config/timezone.js';

/**
 * 持仓计算服务 — 基于交易记录实时计算持仓，集成止损判断
 */
export class HoldingService {

  /**
   * 计算当前持仓
   */
  async calculateHoldings(userId: number): Promise<HoldingView[]> {
    const db = getDb();

    const results = await db
      .select({
        stockCode: trades.stockCode,
        stockName: trades.stockName,
        totalBuyQuantity: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN quantity ELSE 0 END)`,
        totalSellQuantity: sql<number>`SUM(CASE WHEN trade_type = 'SELL' THEN quantity ELSE 0 END)`,
        buyAmount: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN CAST(amount AS DECIMAL(12,2)) ELSE 0 END)`,
        buyQuantity: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN quantity ELSE 0 END)`,
        tradeLatestPrice: sql<number>`SUBSTRING_INDEX(GROUP_CONCAT(CAST(price AS CHAR) ORDER BY trade_time DESC), ',', 1)`,
      })
      .from(trades)
      .where(and(eq(trades.userId, userId), isNull(trades.deletedAt)))
      .groupBy(trades.stockCode, trades.stockName);

    const priceResults = await db
      .select({
        stockCode: stockPrices.stockCode,
        currentPrice: stockPrices.currentPrice,
      })
      .from(stockPrices);

    const priceMap = new Map<string, number>();
    for (const p of priceResults) {
      priceMap.set(p.stockCode, Number(p.currentPrice) || 0);
    }

    const holdings: HoldingView[] = results.map((row: any) => {
      const totalBuyQty = Number(row.totalBuyQuantity) || 0;
      const totalSellQty = Number(row.totalSellQuantity) || 0;
      const holdingQty = totalBuyQty - totalSellQty;
      const buyQty = Number(row.buyQuantity) || 0;
      const buyAmt = Number(row.buyAmount) || 0;
      const avgCostPrice = buyQty > 0 ? buyAmt / buyQty : 0;
      const latestPrice = priceMap.get(row.stockCode) ?? Number(row.tradeLatestPrice) ?? 0;
      const totalCost = holdingQty * avgCostPrice;
      const marketValue = holdingQty * latestPrice;

      return {
        stockCode: row.stockCode,
        stockName: row.stockName,
        totalBuyQuantity: totalBuyQty,
        totalSellQuantity: totalSellQty,
        holdingQuantity: holdingQty,
        avgBuyPrice: avgCostPrice,
        avgCostPrice: avgCostPrice,
        totalCost: Math.round(totalCost * 100) / 100,
        latestPrice: latestPrice,
        marketValue: Math.round(marketValue * 100) / 100,
        unrealizedPnl: Math.round((marketValue - totalCost) * 100) / 100,
        pnlRatio: totalCost > 0 ? Math.round(((marketValue - totalCost) / totalCost) * 10000) / 100 : 0,
        updatedAt: new Date().toISOString(),
      };
    });

    return holdings.filter(h => h.holdingQuantity > 0);
  }

  /**
   * 基于快照表计算当前持仓
   */
  async calculateHoldingsFromSnapshots(userId: number): Promise<HoldingView[]> {
    const db = getDb();

    const allRecords = await db
      .select()
      .from(holdingSnapshots)
      .where(eq(holdingSnapshots.userId, userId))
      // 按上传顺序（id）取每只股票最新快照：snapshot_date 是业务日期，
      // 可能被指定为过去日期，导致清零记录（上传时刻）晚于后续重新入池记录，
      // 误判当前持仓状态；id 单调递增，天然代表「最近一次上传」
      .orderBy(asc(holdingSnapshots.stockCode), desc(holdingSnapshots.id));

    const latestMap = new Map<string, typeof allRecords[0]>();
    for (const record of allRecords) {
      if (!latestMap.has(record.stockCode)) {
        latestMap.set(record.stockCode, record);
      }
    }

    for (const [key, value] of latestMap) {
      if (value.quantity <= 0) {
        latestMap.delete(key);
      }
    }

    const nameFixMap = new Map<string, string>();
    for (const [, row] of latestMap) {
      if (/^\d+$/.test(row.stockName)) {
        nameFixMap.set(row.stockCode, row.stockName);
      }
    }

    if (nameFixMap.size > 0) {
      const fixResults = await db
        .select({
          stockCode: trades.stockCode,
          stockName: trades.stockName,
        })
        .from(trades)
        .where(
          and(
            eq(trades.userId, userId),
            inArray(trades.stockCode, [...nameFixMap.keys()]),
            isNull(trades.deletedAt)
          )
        )
        .groupBy(trades.stockCode, trades.stockName);

      for (const fix of fixResults) {
        if (nameFixMap.has(fix.stockCode)) {
          nameFixMap.set(fix.stockCode, fix.stockName);
        }
      }
    }

    const holdings: HoldingView[] = [];
    for (const [, row] of latestMap) {
      const quantity = row.quantity;
      const costPrice = Number(row.costPrice);
      const latestPrice = Number(row.latestPrice);
      const totalCost = Number(row.totalCost);
      const marketValue = Number(row.marketValue);
      const correctName = nameFixMap.get(row.stockCode) || row.stockName;

      holdings.push({
        stockCode: row.stockCode,
        stockName: correctName,
        totalBuyQuantity: quantity,
        totalSellQuantity: 0,
        holdingQuantity: quantity,
        avgBuyPrice: costPrice,
        avgCostPrice: costPrice,
        totalCost,
        latestPrice,
        marketValue,
        unrealizedPnl: Number(row.unrealizedPnl),
        pnlRatio: Number(row.pnlRatio),
        updatedAt: new Date().toISOString(),
      });
    }

    return holdings;
  }

  /**
   * 查询单只股票的持仓
   */
  async getHoldingByStock(userId: number, stockCode: string): Promise<HoldingView | null> {
    const snapshots = await this.calculateHoldingsFromSnapshots(userId);
    const snapshotHolding = snapshots.find(h => h.stockCode === stockCode);
    if (snapshotHolding) return snapshotHolding;

    const holdings = await this.calculateHoldings(userId);
    return holdings.find(h => h.stockCode === stockCode) || null;
  }

  /**
   * 获取持仓详情（含止损信息和交易轮次）
   */
  async getHoldingDetail(userId: number, stockCode: string): Promise<HoldingDetail | null> {
    const holding = await this.getHoldingByStock(userId, stockCode);
    if (!holding) return null;

    const db = getDb();
    const priceRecord = await db
      .select({
        highestPrice: stockPrices.highestPrice,
      })
      .from(stockPrices)
      .where(eq(stockPrices.stockCode, stockCode))
      .limit(1);

    const highestPrice = Number(priceRecord[0]?.highestPrice) || await this.getRoundHighestPrice(userId, stockCode);

    // trading_rounds 为遗留交易口径，仅保留已结束轮次作只读历史，不再参与轮回统计
    const roundHistory = await tradingRoundService.getRoundHistory(userId, stockCode);
    const closedRounds = roundHistory.filter(r => r.status === 'CLOSED');

    // ★ 轮回次数以上传驱动权威轮为准（股池/快照口径）：
    // 清仓次数（cleared_holdings_history） + 当前轮 = 总轮次；当前轮号与股池 version 对齐
    const [pool] = await db
      .select({ version: stockPool.version })
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);
    const clearedCountResult = await db
      .select({ c: sql<number>`COUNT(*)` })
      .from(clearedHoldingsHistory)
      .where(and(eq(clearedHoldingsHistory.userId, userId), eq(clearedHoldingsHistory.stockCode, stockCode)));
    const clearedCount = Number(clearedCountResult[0]?.c) || 0;

    // 历史已结束轮累计盈亏：清仓历史（清零前未实现盈亏）之和
    const clearedPnlResult = await db
      .select({ pnl: sql<number>`COALESCE(SUM(CAST(${clearedHoldingsHistory.unrealizedPnl} AS DECIMAL(14,2))), 0)` })
      .from(clearedHoldingsHistory)
      .where(and(eq(clearedHoldingsHistory.userId, userId), eq(clearedHoldingsHistory.stockCode, stockCode)));
    const clearedPnl = Number(clearedPnlResult[0]?.pnl) || 0;
    const roundNumber = Math.max(clearedCount + 1, Number(pool?.version) || 1);

    // 当前轮开仓时间：最近一次清仓后第一条正持仓快照的业务日期
    const openDate = await this.getCurrentRoundStartDate(userId, stockCode);
    const currentRound = openDate
      ? { roundNumber, openDate: openDate.toISOString(), status: 'ACTIVE' as const }
      : undefined;

    const currentRoundRecords = await stockPoolService.getLatestRoundRecords(userId, stockCode);
    const latestReviewHolding = await this.getLatestReviewHolding(userId, stockCode);

    return {
      ...holding,
      highestPrice: highestPrice || undefined,
      currentRound,
      roundHistory: closedRounds,
      roundCount: roundNumber,
      clearedPnl,
      currentRoundRecords: currentRoundRecords || [],
      latestReviewHolding: latestReviewHolding || undefined,
    };
  }

  /**
   * 推导当前轮开仓时间（有效边界口径，与 snapshot.provider.calculateProfitMetrics、
   * 前端盈亏趋势图同源）：
   * 1) 参照日 = 最新一条 quantity>0 快照的业务日；
   * 2) 有效边界 = quantity=0 且业务日严格早于参照日的最近一条
   *    （与参照日同日的 qty=0 是漏传清零后同日回补的临时行，会被同日覆盖/批次删除清理，
   *     不认作分界，否则本轮真实峰值会被腰斩）；
   * 3) 取该边界（按 id）之后第一条 quantity>0 快照的业务日期；无边界时取最早正持仓快照日期。
   * @returns 快照的 snapshot_date；无正持仓快照时返回 null
   * 公开方法：快照接口等外部流程复用同一轮次口径，保证图表/表格与详情页一致
   */
  async getCurrentRoundStartDate(userId: number, stockCode: string): Promise<Date | null> {
    const db = getDb();

    // 参照日：当前轮最新一条正持仓快照业务日
    const latestHeld = await db
      .select({ snapshotDate: holdingSnapshots.snapshotDate })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        eq(holdingSnapshots.stockCode, stockCode),
        gt(holdingSnapshots.quantity, 0)
      ))
      .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
      .limit(1);

    if (latestHeld.length === 0) return null;
    const referenceDate = latestHeld[0].snapshotDate;

    // 有效清仓边界：严格早于参照日的最近一条 quantity=0 快照
    const cleared = await db
      .select({ id: holdingSnapshots.id })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        eq(holdingSnapshots.stockCode, stockCode),
        eq(holdingSnapshots.quantity, 0),
        lt(holdingSnapshots.snapshotDate, referenceDate)
      ))
      .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
      .limit(1);

    const conditions: any[] = [
      eq(holdingSnapshots.userId, userId),
      eq(holdingSnapshots.stockCode, stockCode),
      gt(holdingSnapshots.quantity, 0),
    ];
    if (cleared.length > 0) {
      conditions.push(gt(holdingSnapshots.id, cleared[0].id));
    }

    const firstOfRound = await db
      .select({ snapshotDate: holdingSnapshots.snapshotDate })
      .from(holdingSnapshots)
      .where(and(...conditions))
      .orderBy(asc(holdingSnapshots.id))
      .limit(1);

    return firstOfRound[0]?.snapshotDate ?? null;
  }

  /**
   * 查询某只股票最新一条复盘持股记录
   */
  private async getLatestReviewHolding(userId: number, stockCode: string): Promise<ReviewHoldingInfo | null> {
    const db = getDb();
    const result = await db
      .select({
        reviewTime: reviewRecords.reviewTime,
        reviewTitle: reviewRecords.title,
        quantity: reviewHoldings.quantity,
        costPrice: reviewHoldings.costPrice,
        latestPrice: reviewHoldings.latestPrice,
        marketValue: reviewHoldings.marketValue,
        unrealizedPnl: reviewHoldings.unrealizedPnl,
        pnlRatio: reviewHoldings.pnlRatio,
        personalNote: reviewHoldings.personalNote,
        aiAnalysis: reviewHoldings.aiAnalysis,
        aiSuggestion: reviewHoldings.aiSuggestion,
      })
      .from(reviewHoldings)
      .innerJoin(reviewRecords, eq(reviewHoldings.reviewId, reviewRecords.id))
      .where(
        and(
          eq(reviewRecords.userId, userId),
          eq(reviewHoldings.stockCode, stockCode),
          isNull(reviewRecords.deletedAt)
        )
      )
      .orderBy(desc(reviewRecords.reviewTime))
      .limit(1);

    const h = result[0];
    if (!h) return null;

    return {
      reviewTime: toBeijingIso(h.reviewTime),
      reviewTitle: h.reviewTitle,
      quantity: h.quantity,
      costPrice: h.costPrice != null ? parseFloat(h.costPrice as any) : null,
      latestPrice: h.latestPrice != null ? parseFloat(h.latestPrice as any) : null,
      marketValue: h.marketValue != null ? parseFloat(h.marketValue as any) : null,
      unrealizedPnl: h.unrealizedPnl != null ? parseFloat(h.unrealizedPnl as any) : null,
      pnlRatio: h.pnlRatio != null ? parseFloat(h.pnlRatio as any) : null,
      personalNote: h.personalNote,
      aiAnalysis: h.aiAnalysis,
      aiSuggestion: h.aiSuggestion,
    };
  }

  /**
   * 计算本轮次最高价
   */
  private async getRoundHighestPrice(userId: number, stockCode: string): Promise<number> {
    const db = getDb();

    const rounds = await tradingRoundService.getRoundHistory(userId, stockCode);
    const active = rounds.find(r => r.status === 'ACTIVE');
    if (!active) return 0;

    const priceResult = await db
      .select({
        maxPrice: sql<number>`MAX(CAST(price AS DECIMAL(10,3)))`,
      })
      .from(trades)
      .where(
        and(
          eq(trades.userId, userId),
          eq(trades.stockCode, stockCode),
          isNull(trades.deletedAt)
        )
      );

    return Number(priceResult[0]?.maxPrice) || 0;
  }

  /**
   * 按股票来源聚合统计「本轮 + 历史结束轮」盈亏
   */
  async getSourceStats(userId: number): Promise<SourceStatsItem[]> {
    const db = getDb();

    const currentResult = await db
      .select({
        stockSource: stockPool.stockSource,
        count: sql<number>`COUNT(*)`,
        currentPnl: sql<number>`COALESCE(SUM(CAST(${stockPool.unrealizedPnl} AS DECIMAL(14,2))), 0)`,
        currentCost: sql<number>`COALESCE(SUM(${stockPool.quantity} * CAST(${stockPool.costPrice} AS DECIMAL(10,3))), 0)`,
      })
      .from(stockPool)
      .where(and(eq(stockPool.userId, userId), sql`${stockPool.quantity} > 0`, isNull(stockPool.deletedAt)))
      .groupBy(stockPool.stockSource);

    const closedResult = await db
      .select({
        stockSource: tradingRounds.stockSource,
        closedRoundCount: sql<number>`COUNT(*)`,
        closedPnl: sql<number>`COALESCE(SUM(CAST(${tradingRounds.totalProfit} AS DECIMAL(12,2))), 0)`,
      })
      .from(tradingRounds)
      .where(and(eq(tradingRounds.userId, userId), eq(tradingRounds.status, 'CLOSED'), isNull(tradingRounds.deletedAt)))
      .groupBy(tradingRounds.stockSource);

    const clearedResult = await db
      .select({
        stockSource: clearedHoldingsHistory.stockSource,
        clearedRoundCount: sql<number>`COUNT(*)`,
        clearedPnl: sql<number>`COALESCE(SUM(CAST(${clearedHoldingsHistory.unrealizedPnl} AS DECIMAL(12,2))), 0)`,
      })
      .from(clearedHoldingsHistory)
      .where(and(eq(clearedHoldingsHistory.userId, userId), isNull(clearedHoldingsHistory.deletedAt)))
      .groupBy(clearedHoldingsHistory.stockSource);

    const SOURCES = ['SELF_SELECT', 'NORTH_MASTER', 'RIDE_THE_WIND', 'MORNING_STAR'];
    const sourceMap = new Map<string, SourceStatsItem>();
    SOURCES.forEach(s => sourceMap.set(s, {
      stockSource: s,
      count: 0,
      currentPnl: 0,
      currentCost: 0,
      closedRoundCount: 0,
      closedPnl: 0,
      totalPnl: 0,
      totalPnlRatio: 0,
    }));

    for (const row of currentResult) {
      const key = row.stockSource || 'UNKNOWN';
      const item = sourceMap.get(key);
      if (!item) continue;
      item.count = Number(row.count);
      item.currentPnl = Number(row.currentPnl);
      item.currentCost = Number(row.currentCost);
    }

    for (const row of closedResult) {
      const key = row.stockSource || 'UNKNOWN';
      const item = sourceMap.get(key);
      if (!item) continue;
      item.closedRoundCount = Number(row.closedRoundCount);
      item.closedPnl = Number(row.closedPnl);
    }

    for (const row of clearedResult) {
      const key = row.stockSource || 'UNKNOWN';
      const item = sourceMap.get(key);
      if (!item) continue;
      item.closedRoundCount += Number(row.clearedRoundCount);
      item.closedPnl += Number(row.clearedPnl);
    }

    const result: SourceStatsItem[] = [];
    for (const item of sourceMap.values()) {
      const totalPnl = item.currentPnl + item.closedPnl;
      const totalPnlRatio = item.currentCost > 0 ? (totalPnl / item.currentCost) * 100 : 0;
      result.push({ ...item, totalPnl, totalPnlRatio });
    }
    return result;
  }
}

export const holdingService = new HoldingService();
