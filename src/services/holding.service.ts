import { eq, sql, and, desc, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { trades } from '../db/schema.js';
import type { HoldingView } from '../types/index.js';

/**
 * 持仓计算服务 — 基于交易记录实时计算持仓
 */
export class HoldingService {

  /**
   * 计算当前持仓
   * 从trades表按stock_code分组聚合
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
        buyAmount: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN amount ELSE 0 END)`,
        buyQuantity: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN quantity ELSE 0 END)`,
        latestPrice: sql<number>`SUBSTRING_INDEX(GROUP_CONCAT(CAST(price AS CHAR) ORDER BY trade_time DESC), ',', 1)`,
      })
      .from(trades)
      .where(isNull(trades.deletedAt))
      .groupBy(trades.stockCode, trades.stockName);

    const holdings: HoldingView[] = results.map((row: any) => {
      const totalBuyQty = Number(row.totalBuyQuantity) || 0;
      const totalSellQty = Number(row.totalSellQuantity) || 0;
      const holdingQty = totalBuyQty - totalSellQty;
      const buyQty = Number(row.buyQuantity) || 0;
      const buyAmt = Number(row.buyAmount) || 0;
      const avgCostPrice = buyQty > 0 ? buyAmt / buyQty : 0;
      const latestPrice = Number(row.latestPrice) || 0;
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
}

export const holdingService = new HoldingService();
