import { eq, sql, and, desc, asc, isNull, inArray } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { trades, stockPrices, holdingSnapshots, tradingRounds, stockPool, clearedHoldingsHistory, reviewHoldings, reviewRecords } from '../db/schema.js';
import { tradingRoundService } from './tradingRound.service.js';
import { stockPoolService } from './stockPool.service.js';
import type { HoldingView, HoldingDetail, SourceStatsItem, ReviewHoldingInfo } from '../types/index.js';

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
      .orderBy(asc(holdingSnapshots.stockCode), desc(holdingSnapshots.snapshotDate));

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

    const roundHistory = await tradingRoundService.getRoundHistory(userId, stockCode);
    const currentRound = roundHistory.find(r => r.status === 'ACTIVE');

    const closedRounds = roundHistory.filter(r => r.status === 'CLOSED');
    const roundCount = closedRounds.length + 1;

    const currentRoundRecords = await stockPoolService.getLatestRoundRecords(userId, stockCode);
    const latestReviewHolding = await this.getLatestReviewHolding(userId, stockCode);

    return {
      ...holding,
      highestPrice: highestPrice || undefined,
      currentRound,
      roundHistory: closedRounds,
      roundCount,
      currentRoundRecords: currentRoundRecords || [],
      latestReviewHolding: latestReviewHolding || undefined,
    };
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
      reviewTime: h.reviewTime.toISOString(),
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
