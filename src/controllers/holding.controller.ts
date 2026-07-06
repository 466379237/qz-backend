import { Context } from 'hono';
import { eq } from 'drizzle-orm';
import { holdingService } from '../services/holding.service.js';
import { stockPriceService } from '../services/stockPrice.service.js';
import { tradeService } from '../services/trade.service.js';
import { getDb } from '../config/database.js';
import { stockPrices } from '../db/schema.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 持仓查询控制器
 */
export const holdingController = {
  /**
   * GET /api/holdings
   * 查询当前持仓（实时计算）
   */
  async getHoldings(c: Context) {
    try {
      const holdings = await holdingService.calculateHoldings();
      return c.json(success(holdings));
    } catch (error: any) {
      logger.error('查询持仓失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/holdings/:stockCode
   * 查询单只股票持仓
   */
  async getHoldingByStock(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const holding = await holdingService.getHoldingByStock(stockCode);
      if (!holding) {
        return c.json(fail(1005, '该股票无持仓记录'));
      }
      return c.json(success(holding));
    } catch (error: any) {
      logger.error('查询单只股票持仓失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/holdings/:stockCode/detail
   * 查询持仓详情（含交易记录、轮次信息、最高盈利、跌落）
   */
  async getHoldingDetail(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const holding = await holdingService.getHoldingDetail(stockCode);
      if (!holding) {
        return c.json(fail(1005, '该股票无持仓记录'));
      }

      // 获取交易记录
      const tradesResult = await tradeService.getTrades({ stockCode, pageSize: 100 });

      // 计算最高盈利和当前跌落
      const highestPrice = holding.highestPrice || holding.latestPrice;
      const highestProfit = holding.holdingQuantity * (highestPrice - holding.avgCostPrice);
      const currentDrawdown = highestPrice > 0
        ? ((highestPrice - holding.latestPrice) / highestPrice) * 100
        : 0;

      return c.json(success({
        ...holding,
        trades: tradesResult.list,
        highestProfit: Math.round(highestProfit * 100) / 100,
        currentDrawdown: Math.round(currentDrawdown * 100) / 100,
      }));
    } catch (error: any) {
      logger.error('查询持仓详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/holdings/sync-price
   * 同步所有持仓股票的实时价格
   */
  async syncPrices(c: Context) {
    try {
      const db = getDb();

      // 获取当前所有持仓
      const holdings = await holdingService.calculateHoldings();
      if (!holdings.length) {
        return c.json(success({ message: '无持仓股票需要同步' }));
      }

      // 提取所有股票代码
      const stockCodes = holdings.map(h => h.stockCode);

      // 批量获取实时价格
      const realtimePrices = await stockPriceService.getBatchRealtimePrices(stockCodes);

      // 构建同步结果并保存到数据库
      const syncResults = [];
      for (const h of holdings) {
        const newPrice = realtimePrices[h.stockCode];
        const synced = !!newPrice;

        if (synced) {
          // 检查是否已存在该股票的价格记录
          const existing = await db
            .select()
            .from(stockPrices)
            .where(eq(stockPrices.stockCode, h.stockCode))
            .limit(1);

          if (existing.length > 0) {
            // 计算本轮次最高价：取历史最高价与当前价中的较大者
            const oldHighest = Number(existing[0].highestPrice) || 0;
            const newHighest = Math.max(oldHighest, newPrice);

            // 更新价格和最高价
            await db
              .update(stockPrices)
              .set({
                currentPrice: newPrice.toString(),
                stockName: h.stockName,
                highestPrice: newHighest.toString(),
                updatedAt: new Date(),
              })
              .where(eq(stockPrices.stockCode, h.stockCode));
          } else {
            // 插入新价格，最高价初始化为当前价
            await db.insert(stockPrices).values({
              stockCode: h.stockCode,
              stockName: h.stockName,
              currentPrice: newPrice.toString(),
              highestPrice: newPrice.toString(),
              updatedAt: new Date(),
            });
          }
        }

        syncResults.push({
          stockCode: h.stockCode,
          stockName: h.stockName,
          oldPrice: h.latestPrice,
          newPrice: newPrice ?? h.latestPrice,
          synced
        });
      }

      const successCount = syncResults.filter(r => r.synced).length;
      logger.info(`股价同步完成: ${successCount}/${holdings.length} 只股票更新成功`);

      return c.json(success({
        message: `成功同步 ${successCount} 只股票价格`,
        results: syncResults
      }));
    } catch (error: any) {
      logger.error('同步股价失败:', error.message);
      return c.json(fail(5000, '同步股价失败'));
    }
  },
};
