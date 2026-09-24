import { Context } from 'hono';
import { eq, and, sql, isNull } from 'drizzle-orm';
import { getCurrentUserId } from '../utils/auth.js';
import { holdingService } from '../services/holding.service.js';
import { dataFetch } from '../modules/data-fetch/index.js';
import { snapshotService } from '../modules/data-analysis/providers/business/snapshot.provider.js';
import { tradeService } from '../services/trade.service.js';
import { getDb } from '../config/database.js';
import { stockPrices, stockPool } from '../db/schema.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { roundPriceByType } from '../utils/securityType.js';
import type { HoldingView, UpdateHoldingStatusDto } from '../types/index.js';

/**
 * 持仓查询控制器
 */
export const holdingController = {
  async getSourceStats(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stats = await holdingService.getSourceStats(userId);
      return c.json(success(stats));
    } catch (error: any) {
      logger.error('查询来源盈亏统计失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getHoldings(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const db = getDb();
      const poolRecords = await db
        .select()
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          sql`${stockPool.quantity} > 0`,
          sql`${stockPool.deletedAt} IS NULL`
        ))
        .orderBy(sql`${stockPool.stockCode} ASC`);

      const holdings: HoldingView[] = poolRecords.map(p => {
        const quantity = p.quantity || 0;
        const costPrice = Number(p.costPrice) || 0;
        const latestPrice = Number(p.latestPrice) || 0;
        const totalCost = Math.round(quantity * costPrice * 100) / 100;

        return {
          stockCode: p.stockCode,
          stockName: p.stockName,
          totalBuyQuantity: quantity,
          totalSellQuantity: 0,
          holdingQuantity: quantity,
          avgBuyPrice: costPrice,
          avgCostPrice: costPrice,
          totalCost,
          latestPrice,
          marketValue: Number(p.marketValue) || 0,
          unrealizedPnl: Number(p.unrealizedPnl) || 0,
          pnlRatio: Number(p.pnlRatio) || 0,
          currentDrawdown: Number(p.currentDrawdown) || 0,
          roundHoldingCost: Number((p as any).roundHoldingCost) || 0,
          updatedAt: p.updatedAt
            ? new Date(p.updatedAt as any).toISOString()
            : new Date().toISOString(),
          warningLine: p.warningLine ? Number(p.warningLine) : undefined,
          withdrawalLine: p.withdrawalLine ? Number(p.withdrawalLine) : undefined,
          holdingStatus: p.stockStatus || '持有',
          dangerLevel: (p.dangerLevel || 'safe') as 'safe' | 'warning' | 'danger',
          stockSource: (p as any).stockSource || undefined,
          stockTags: (p as any).stockTags || undefined,
        };
      });

      return c.json(success(holdings));
    } catch (error: any) {
      logger.error('查询持仓失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getHoldingByStock(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const db = getDb();
      const [poolRecord] = await db
        .select()
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, stockCode),
          sql`${stockPool.deletedAt} IS NULL`
        ))
        .limit(1);

      if (!poolRecord) {
        return c.json(fail(1005, '该股票无持仓记录'));
      }

      const quantity = poolRecord.quantity || 0;
      const costPrice = Number(poolRecord.costPrice) || 0;
      const latestPrice = Number(poolRecord.latestPrice) || 0;
      const totalCost = Math.round(quantity * costPrice * 100) / 100;

      return c.json(success({
        stockCode: poolRecord.stockCode,
        stockName: poolRecord.stockName,
        totalBuyQuantity: quantity,
        totalSellQuantity: 0,
        holdingQuantity: quantity,
        avgBuyPrice: costPrice,
        avgCostPrice: costPrice,
        totalCost,
        latestPrice,
        marketValue: Number(poolRecord.marketValue) || 0,
        unrealizedPnl: Number(poolRecord.unrealizedPnl) || 0,
        pnlRatio: Number(poolRecord.pnlRatio) || 0,
        updatedAt: poolRecord.updatedAt
          ? new Date(poolRecord.updatedAt as any).toISOString()
          : new Date().toISOString(),
        warningLine: poolRecord.warningLine ? Number(poolRecord.warningLine) : undefined,
        withdrawalLine: poolRecord.withdrawalLine ? Number(poolRecord.withdrawalLine) : undefined,
        holdingStatus: poolRecord.stockStatus || '持有',
        dangerLevel: (poolRecord.dangerLevel || 'safe') as 'safe' | 'warning' | 'danger',
        stockTags: (poolRecord as any).stockTags || undefined,
      }));
    } catch (error: any) {
      logger.error('查询单只股票持仓失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getHoldingDetail(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const db = getDb();

      const poolRecord = await db
        .select()
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, stockCode),
          sql`${stockPool.deletedAt} IS NULL`
        ))
        .limit(1);

      if (poolRecord.length === 0) {
        return c.json(fail(1005, '该股票无持仓记录'));
      }

      const p = poolRecord[0];
      const holding = await holdingService.getHoldingDetail(userId, stockCode);
      const tradesResult = await tradeService.getTrades(userId, { stockCode, pageSize: 100 });

      return c.json(success({
        ...holding,
        trades: tradesResult.list,
        holdingQuantity: p.quantity || 0,
        avgCostPrice: Number(p.costPrice) || 0,
        latestPrice: Number(p.latestPrice) || 0,
        marketValue: Number(p.marketValue) || 0,
        unrealizedPnl: Number(p.unrealizedPnl) || 0,
        pnlRatio: Number(p.pnlRatio) || 0,
        highestProfit: Number(p.highestProfit) || 0,
        currentDrawdown: Number(p.currentDrawdown) || 0,
        warningLine: p.warningLine ? Number(p.warningLine) : undefined,
        withdrawalLine: p.withdrawalLine ? Number(p.withdrawalLine) : undefined,
        holdingStatus: p.stockStatus || '持有',
        dangerLevel: (p.dangerLevel || 'safe') as 'safe' | 'warning' | 'danger',
        stockSource: (p as any).stockSource || undefined,
        stockTags: (p as any).stockTags || undefined,
      }));
    } catch (error: any) {
      logger.error('查询持仓详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async syncPrices(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const db = getDb();

      const holdings = await holdingService.calculateHoldings(userId);
      if (!holdings.length) {
        return c.json(success({ message: '无持仓股票需要同步' }));
      }

      const stockCodes = holdings.map(h => h.stockCode);
      // 统一经 data-fetch 门面获取批量实时行情
      const result = await dataFetch.quote.getBatch(stockCodes);
      if (!result.success || !result.data) {
        throw new Error(result.message || '批量行情获取失败');
      }
      const realtimePrices = result.data;

      const syncResults = [];
      for (const h of holdings) {
        const newPrice = realtimePrices[h.stockCode];
        const synced = !!newPrice;
        // 实时价按证券类型舍入（股票 2 位 / ETF·转债 3 位），与 stock_prices 展示口径一致
        const roundedPrice = synced ? Number(roundPriceByType(newPrice, h.stockCode)) : 0;

        if (synced) {
          const existing = await db
            .select()
            .from(stockPrices)
            .where(eq(stockPrices.stockCode, h.stockCode))
            .limit(1);

          if (existing.length > 0) {
            const oldHighest = Number(existing[0].highestPrice) || 0;
            const newHighest = Math.max(oldHighest, roundedPrice);

            await db
              .update(stockPrices)
              .set({
                currentPrice: roundedPrice.toString(),
                stockName: h.stockName,
                highestPrice: newHighest.toString(),
                updatedAt: new Date(),
              })
              .where(eq(stockPrices.stockCode, h.stockCode));
          } else {
            await db.insert(stockPrices).values({
              stockCode: h.stockCode,
              stockName: h.stockName,
              currentPrice: roundedPrice.toString(),
              highestPrice: roundedPrice.toString(),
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

      for (const h of holdings) {
        const newPrice = realtimePrices[h.stockCode] ?? h.latestPrice;
        const marketValue = h.holdingQuantity * newPrice;
        const unrealizedPnl = marketValue - h.totalCost;
        const pnlRatio = h.totalCost > 0 ? (unrealizedPnl / h.totalCost) * 100 : 0;

        await snapshotService.recalculateHoldingMetrics(
          userId,
          h.stockCode, h.stockName,
          h.holdingQuantity, h.avgCostPrice, newPrice,
          marketValue, unrealizedPnl, pnlRatio
        );
      }

      return c.json(success({
        message: `成功同步 ${successCount} 只股票价格`,
        results: syncResults
      }));
    } catch (error: any) {
      logger.error('同步股价失败:', error.message);
      return c.json(fail(5000, '同步股价失败'));
    }
  },

  async updateHoldingStatus(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const body = await c.req.json<UpdateHoldingStatusDto>();
      if (!body.holdingStatus) {
        return c.json(fail(4001, '持股状态不能为空'));
      }

      const db = getDb();
      await db
        .update(stockPool)
        .set({ stockStatus: body.holdingStatus, updatedAt: new Date() } as any)
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, stockCode),
          isNull(stockPool.deletedAt)
        ));

      logger.info(`更新持股状态: ${stockCode} → ${body.holdingStatus}`);
      return c.json(success({ stockCode, holdingStatus: body.holdingStatus }, '更新成功'));
    } catch (error: any) {
      logger.error('更新持股状态失败:', error.message);
      return c.json(fail(5000, '更新持股状态失败'));
    }
  },

  async updateStockSource(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const { stockSource } = await c.req.json();
      if (!stockSource) {
        return c.json(fail(1001, '股票来源不能为空'));
      }
      const db = getDb();
      await db
        .update(stockPool)
        .set({ stockSource, updatedAt: new Date() })
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, stockCode),
          isNull(stockPool.deletedAt)
        ));
      return c.json(success(null, '股票来源更新成功'));
    } catch (error: any) {
      logger.error('更新股票来源失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async updateStockTags(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const stockCode = c.req.param('stockCode');
      const { stockTags } = await c.req.json();
      if (stockTags === undefined || stockTags === null) {
        return c.json(fail(4001, '股票标签不能为空'));
      }
      const db = getDb();
      await db
        .update(stockPool)
        .set({ stockTags, updatedAt: new Date() })
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, stockCode),
          isNull(stockPool.deletedAt)
        ));
      logger.info(`更新股票标签: ${stockCode} → ${stockTags}`);
      return c.json(success({ stockCode, stockTags }, '股票标签更新成功'));
    } catch (error: any) {
      logger.error('更新股票标签失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
