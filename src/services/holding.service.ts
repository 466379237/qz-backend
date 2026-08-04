import { eq, sql, and, desc, asc, isNull, inArray } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { trades, stockPrices, holdingSnapshots, tradingRounds, stockPool, clearedHoldingsHistory } from '../db/schema.js';
import { tradingRoundService } from './tradingRound.service.js';
import { stockPoolService } from './stockPool.service.js';
import type { HoldingView, HoldingDetail, SourceStatsItem } from '../types/index.js';

/**
 * 持仓计算服务 — 基于交易记录实时计算持仓，集成止损判断
 */
export class HoldingService {

  /**
   * 计算当前持仓
   * 从trades表按stock_code分组聚合，优先从stock_prices表获取最新价格
   */
  async calculateHoldings(): Promise<HoldingView[]> {
    const db = getDb();

    // 查询所有未删除的交易记录，按股票分组统计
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
      .where(isNull(trades.deletedAt))
      .groupBy(trades.stockCode, trades.stockName);

    // 查询stock_prices表中的所有实时价格
    const priceResults = await db
      .select({
        stockCode: stockPrices.stockCode,
        currentPrice: stockPrices.currentPrice,
      })
      .from(stockPrices);

    // 构建价格映射表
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
      // 优先使用stock_prices表中的实时价格，否则使用交易记录中的最新价格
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

    // 只返回持仓数量 > 0 的记录
    return holdings.filter(h => h.holdingQuantity > 0);
  }

  /**
   * 基于快照表计算当前持仓
   * 从 holding_snapshots 表查询每只股票的最新快照记录作为持仓数据
   */
  async calculateHoldingsFromSnapshots(): Promise<HoldingView[]> {
    const db = getDb();

    // 查询所有快照记录，按股票代码和日期排序（同股票取最新一条）
    const allRecords = await db
      .select()
      .from(holdingSnapshots)
      .orderBy(asc(holdingSnapshots.stockCode), desc(holdingSnapshots.snapshotDate));

    // 用 Map 取每只股票的最新一条（不论 quantity）
    const latestMap = new Map<string, typeof allRecords[0]>();
    for (const record of allRecords) {
      if (!latestMap.has(record.stockCode)) {
        latestMap.set(record.stockCode, record);
      }
    }

    // 过滤掉 quantity=0 的记录（已清仓的股票）
    for (const [key, value] of latestMap) {
      if (value.quantity <= 0) {
        latestMap.delete(key);
      }
    }

    // 收集需要修正名称的股票代码（名称是纯数字的说明存成了代码）
    const nameFixMap = new Map<string, string>();
    for (const [, row] of latestMap) {
      if (/^\d+$/.test(row.stockName)) {
        nameFixMap.set(row.stockCode, row.stockName);
      }
    }

    // 批量从 trades 表查询正确的股票名称
    if (nameFixMap.size > 0) {
      const fixResults = await db
        .select({
          stockCode: trades.stockCode,
          stockName: trades.stockName,
        })
        .from(trades)
        .where(
          and(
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

      // 修正名称：如果名称是纯数字，使用从 trades 查到的正确名称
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
   * 优先使用快照数据，无快照时回退到交易记录计算
   */
  async getHoldingByStock(stockCode: string): Promise<HoldingView | null> {
    // 优先从快照获取
    const snapshots = await this.calculateHoldingsFromSnapshots();
    const snapshotHolding = snapshots.find(h => h.stockCode === stockCode);
    if (snapshotHolding) return snapshotHolding;

    // 回退到交易记录计算
    const holdings = await this.calculateHoldings();
    return holdings.find(h => h.stockCode === stockCode) || null;
  }

  /**
   * 获取持仓详情（含止损信息和交易轮次）
   * 扩展 calculateHoldings，增加止损配置、最高价、轮次信息
   * @param stockCode 股票代码
   */
  async getHoldingDetail(stockCode: string): Promise<HoldingDetail | null> {
    const holding = await this.getHoldingByStock(stockCode);
    if (!holding) return null;

    // 从 stock_prices 表查询本轮次最高价
    const db = getDb();
    const priceRecord = await db
      .select({
        highestPrice: stockPrices.highestPrice,
      })
      .from(stockPrices)
      .where(eq(stockPrices.stockCode, stockCode))
      .limit(1);

    const highestPrice = Number(priceRecord[0]?.highestPrice) || await this.getRoundHighestPrice(stockCode);

    // 查询当前轮次和历史轮次
    const roundHistory = await tradingRoundService.getRoundHistory(stockCode);
    const currentRound = roundHistory.find(r => r.status === 'ACTIVE');

    // 计算总轮回次数（历史已关闭轮次 + 当前轮）
    const closedRounds = roundHistory.filter(r => r.status === 'CLOSED');
    const roundCount = closedRounds.length + 1;

    // 获取当前轮次的原因和备注记录
    const currentRoundRecords = await stockPoolService.getLatestRoundRecords(stockCode);

    return {
      ...holding,
      highestPrice: highestPrice || undefined,
      currentRound,
      roundHistory: closedRounds,
      roundCount,
      currentRoundRecords: currentRoundRecords || [],
    };
  }

  /**
   * 计算本轮次最高价
   * 从当前轮次开仓时间后的所有交易中取最高买入/卖出价格
   * @param stockCode 股票代码
   */
  private async getRoundHighestPrice(stockCode: string): Promise<number> {
    const db = getDb();

    // 查询当前活跃轮次的开仓时间
    const activeRound = await tradingRoundService.getOrCreateActiveRound(stockCode, '', new Date());
    // 仅用已有轮次查询，不创建新轮次
    const rounds = await tradingRoundService.getRoundHistory(stockCode);
    const active = rounds.find(r => r.status === 'ACTIVE');
    if (!active) return 0;

    // 查询该轮次开仓后的所有交易价格
    const priceResult = await db
      .select({
        maxPrice: sql<number>`MAX(CAST(price AS DECIMAL(10,3)))`,
      })
      .from(trades)
      .where(
        and(
          eq(trades.stockCode, stockCode),
          isNull(trades.deletedAt)
        )
      );

    return Number(priceResult[0]?.maxPrice) || 0;
  }

  /**
   * 按股票来源聚合统计「本轮 + 历史结束轮」盈亏
   * 本轮：stock_pool 表 quantity>0 的 unrealized_pnl / total_cost
   * 历史：trading_rounds 表 status=CLOSED 的 total_profit
   * 仅返回 4 个标准来源（自选/北向大师/乘风而上/早盘之星），UNKNOWN 来源不展示
   */
  async getSourceStats(): Promise<SourceStatsItem[]> {
    const db = getDb();

    // 1. 本轮聚合：从 stock_pool 按 stock_source 分组
    const currentResult = await db
      .select({
        stockSource: stockPool.stockSource,
        count: sql<number>`COUNT(*)`,
        currentPnl: sql<number>`COALESCE(SUM(CAST(${stockPool.unrealizedPnl} AS DECIMAL(14,2))), 0)`,
        currentCost: sql<number>`COALESCE(SUM(${stockPool.quantity} * CAST(${stockPool.costPrice} AS DECIMAL(10,3))), 0)`,
      })
      .from(stockPool)
      .where(and(sql`${stockPool.quantity} > 0`, isNull(stockPool.deletedAt)))
      .groupBy(stockPool.stockSource);

    // 2. 历史聚合：从 trading_rounds 按 stock_source 分组（status=CLOSED）
    const closedResult = await db
      .select({
        stockSource: tradingRounds.stockSource,
        closedRoundCount: sql<number>`COUNT(*)`,
        closedPnl: sql<number>`COALESCE(SUM(CAST(${tradingRounds.totalProfit} AS DECIMAL(12,2))), 0)`,
      })
      .from(tradingRounds)
      .where(and(eq(tradingRounds.status, 'CLOSED'), isNull(tradingRounds.deletedAt)))
      .groupBy(tradingRounds.stockSource);

    // 2.5 历史聚合补充：从 cleared_holdings_history 按 stock_source 分组（快照清零轮次）
    // 覆盖交易卖出之外通过快照清零进入下一轮的历史盈亏
    const clearedResult = await db
      .select({
        stockSource: clearedHoldingsHistory.stockSource,
        clearedRoundCount: sql<number>`COUNT(*)`,
        clearedPnl: sql<number>`COALESCE(SUM(CAST(${clearedHoldingsHistory.unrealizedPnl} AS DECIMAL(12,2))), 0)`,
      })
      .from(clearedHoldingsHistory)
      .where(isNull(clearedHoldingsHistory.deletedAt))
      .groupBy(clearedHoldingsHistory.stockSource);

    // 3. 合并两个数据源（4 个标准来源的骨架，UNKNOWN 不展示）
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
      if (!item) continue; // 非标准来源跳过
      item.count = Number(row.count);
      item.currentPnl = Number(row.currentPnl);
      item.currentCost = Number(row.currentCost);
    }

    for (const row of closedResult) {
      const key = row.stockSource || 'UNKNOWN';
      const item = sourceMap.get(key);
      if (!item) continue; // 非标准来源跳过
      item.closedRoundCount = Number(row.closedRoundCount);
      item.closedPnl = Number(row.closedPnl);
    }

    // 2.5 合并 cleared_holdings_history（快照清零历史，累加到历史汇总）
    // 历史回填记录的 stockSource 为 NULL，归为 UNKNOWN 不计入展示；新增清零事件会从 stock_pool 捕获真实来源
    for (const row of clearedResult) {
      const key = row.stockSource || 'UNKNOWN';
      const item = sourceMap.get(key);
      if (!item) continue; // 非标准来源跳过
      item.closedRoundCount += Number(row.clearedRoundCount);
      item.closedPnl += Number(row.clearedPnl);
    }

    // 4. 计算累计盈亏与累计盈亏率，返回 4 个标准来源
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
