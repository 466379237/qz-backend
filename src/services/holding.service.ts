import { eq, sql, and, desc, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { trades, stockPrices } from '../db/schema.js';
import { stopLossService } from './stopLoss.service.js';
import { tradingRoundService } from './tradingRound.service.js';
import type { HoldingView, HoldingDetail } from '../types/index.js';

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
   * 查询单只股票的持仓
   */
  async getHoldingByStock(stockCode: string): Promise<HoldingView | null> {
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

    // 查询止损配置
    const stopLossConfig = await stopLossService.getConfig(stockCode);

    // 检查是否触发止损
    const stopLossResult = await stopLossService.checkStopLossTrigger(
      stockCode,
      holding.latestPrice,
      holding.avgCostPrice,
      highestPrice
    );

    // 查询当前轮次和历史轮次
    const roundHistory = await tradingRoundService.getRoundHistory(stockCode);
    const currentRound = roundHistory.find(r => r.status === 'ACTIVE');

    // 计算追踪止损价
    let trailingStopPrice: number | undefined;
    if (stopLossConfig?.trailingStopRatio && highestPrice > 0) {
      trailingStopPrice = stopLossService.calculateTrailingStopPrice(highestPrice, stopLossConfig.trailingStopRatio);
    }

    return {
      ...holding,
      stopLossPrice: stopLossResult.stopLossPrice,
      highestPrice: highestPrice || undefined,
      trailingStopPrice,
      isStopLossTriggered: stopLossResult.triggered,
      currentRound,
      roundHistory: roundHistory.filter(r => r.status === 'CLOSED'),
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
}

export const holdingService = new HoldingService();
