import { Context } from 'hono';
import { eq, and, sql, isNull } from 'drizzle-orm';
import { holdingService } from '../services/holding.service.js';
import { stockPriceService } from '../services/stockPrice.service.js';
import { snapshotService } from '../services/snapshot.service.js';
import { tradeService } from '../services/trade.service.js';
import { getDb } from '../config/database.js';
import { stockPrices, stockPool } from '../db/schema.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { HoldingView, UpdateHoldingStatusDto } from '../types/index.js';

/**
 * 持仓查询控制器
 */
export const holdingController = {
  /**
   * GET /api/v1/holdings/source-stats
   * 按股票来源聚合统计「本轮 + 历史结束轮」盈亏
   * 本轮：stock_pool 表 quantity>0 的 unrealized_pnl / total_cost
   * 历史：trading_rounds 表 status=CLOSED 的 total_profit
   */
  async getSourceStats(c: Context) {
    try {
      const stats = await holdingService.getSourceStats();
      return c.json(success(stats));
    } catch (error: any) {
      logger.error('查询来源盈亏统计失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/holdings
   * 查询当前持仓 — 统一从 stock_pool 表读取（唯一数据源）
   * 过滤条件：quantity > 0 AND deletedAt IS NULL
   */
  async getHoldings(c: Context) {
    try {
      const db = getDb();
      const poolRecords = await db
        .select()
        .from(stockPool)
        .where(and(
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

  /**
   * GET /api/holdings/:stockCode
   * 查询单只股票持仓 — 从 stock_pool 表读取
   */
  async getHoldingByStock(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const db = getDb();
      const [poolRecord] = await db
        .select()
        .from(stockPool)
        .where(and(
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

  /**
   * GET /api/holdings/:stockCode/detail
   * 查询持仓详情 — 只从 stock_pool 读取（唯一数据源）
   * stock_pool 无记录时直接返回无持仓
   */
  async getHoldingDetail(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const db = getDb();

      // 从 stock_pool 查询
      const poolRecord = await db
        .select()
        .from(stockPool)
        .where(and(eq(stockPool.stockCode, stockCode), sql`${stockPool.deletedAt} IS NULL`))
        .limit(1);

      if (poolRecord.length === 0) {
        return c.json(fail(1005, '该股票无持仓记录'));
      }

      const p = poolRecord[0];
      // 获取辅助信息：交易记录、轮次信息等
      const holding = await holdingService.getHoldingDetail(stockCode);
      const tradesResult = await tradeService.getTrades({ stockCode, pageSize: 100 });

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

      // 同步价格后，重新计算每只股票的盈利指标和持股状态
      for (const h of holdings) {
        const newPrice = realtimePrices[h.stockCode] ?? h.latestPrice;
        const marketValue = h.holdingQuantity * newPrice;
        const unrealizedPnl = marketValue - h.totalCost;
        const pnlRatio = h.totalCost > 0 ? (unrealizedPnl / h.totalCost) * 100 : 0;

        await snapshotService.recalculateHoldingMetrics(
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

  /**
   * PATCH /api/holdings/holding-status/:stockCode
   * 更新持股状态
   */
  async updateHoldingStatus(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const body = await c.req.json<UpdateHoldingStatusDto>();
      if (!body.holdingStatus) {
        return c.json(fail(4001, '持股状态不能为空'));
      }

      const db = getDb();
      // 直接更新 stock_pool 的持股状态
      await db
        .update(stockPool)
        .set({ stockStatus: body.holdingStatus, updatedAt: new Date() } as any)
        .where(and(eq(stockPool.stockCode, stockCode), isNull(stockPool.deletedAt)));

      logger.info(`更新持股状态: ${stockCode} → ${body.holdingStatus}`);
      return c.json(success({ stockCode, holdingStatus: body.holdingStatus }, '更新成功'));
    } catch (error: any) {
      logger.error('更新持股状态失败:', error.message);
      return c.json(fail(5000, '更新持股状态失败'));
    }
  },

  /**
   * PATCH /api/holdings/stock-source/:stockCode
   * 更新股票来源（直接更新 stock_pool 表）
   */
  async updateStockSource(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const { stockSource } = await c.req.json();
      if (!stockSource) {
        return c.json(fail(1001, '股票来源不能为空'));
      }
      const db = getDb();
      await db
        .update(stockPool)
        .set({ stockSource, updatedAt: new Date() })
        .where(and(eq(stockPool.stockCode, stockCode), isNull(stockPool.deletedAt)));
      return c.json(success(null, '股票来源更新成功'));
    } catch (error: any) {
      logger.error('更新股票来源失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PATCH /api/holdings/stock-tags/:stockCode
   * 更新股票标签（逗号分隔字符串）
   */
  async updateStockTags(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const { stockTags } = await c.req.json();
      if (stockTags === undefined || stockTags === null) {
        return c.json(fail(4001, '股票标签不能为空'));
      }
      const db = getDb();
      await db
        .update(stockPool)
        .set({ stockTags, updatedAt: new Date() })
        .where(and(eq(stockPool.stockCode, stockCode), isNull(stockPool.deletedAt)));
      logger.info(`更新股票标签: ${stockCode} → ${stockTags}`);
      return c.json(success({ stockCode, stockTags }, '股票标签更新成功'));
    } catch (error: any) {
      logger.error('更新股票标签失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
