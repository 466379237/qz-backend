import { Context } from 'hono';
import { eq, and, sql, inArray } from 'drizzle-orm';
import { holdingService } from '../services/holding.service.js';
import { stockPriceService } from '../services/stockPrice.service.js';
import { snapshotService } from '../services/snapshot.service.js';
import { tradeService } from '../services/trade.service.js';
import { getDb } from '../config/database.js';
import { stockPrices, stopLossConfigs, stockPool } from '../db/schema.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import type { HoldingView, UpdateHoldingStatusDto } from '../types/index.js';

/**
 * 为持仓数据叠加止损配置信息（持股状态、警戒线、撤离线、危险等级）
 */
async function enrichHoldings(holdings: HoldingView[]): Promise<HoldingView[]> {
  if (!holdings.length) return holdings;

  const db = getDb();

  // 批量查询股池数据（优先使用股池中的持股状态/警戒线/撤离线）
  const stockCodes = holdings.map(h => h.stockCode);
  const poolRecords = await db
    .select()
    .from(stockPool)
    .where(
      and(
        inArray(stockPool.stockCode, stockCodes),
        sql`${stockPool.deletedAt} IS NULL`
      )
    );

  const poolMap = new Map(poolRecords.map(p => [p.stockCode, p]));

  // fallback: 从 stop_loss_configs 读取（兼容历史数据）
  const configs = await db
    .select({
      stockCode: stopLossConfigs.stockCode,
      warningLine: stopLossConfigs.warningLine,
      withdrawalLine: stopLossConfigs.withdrawalLine,
      holdingStatus: stopLossConfigs.holdingStatus,
    })
    .from(stopLossConfigs)
    .where(
        and(
          inArray(stopLossConfigs.stockCode, stockCodes),
          sql`${stopLossConfigs.deletedAt} IS NULL`
        )
      );

  const configMap = new Map(configs.map(c => [c.stockCode, c]));

  return holdings.map(h => {
    // 优先使用股池数据
    const pool = poolMap.get(h.stockCode);
    if (pool) {
      return {
        ...h,
        warningLine: pool.warningLine ? Number(pool.warningLine) : undefined,
        withdrawalLine: pool.withdrawalLine ? Number(pool.withdrawalLine) : undefined,
        holdingStatus: pool.stockStatus || '持有',
        dangerLevel: (pool.dangerLevel || 'safe') as 'safe' | 'warning' | 'danger',
      };
    }
    // fallback: 使用 stop_loss_configs
    const config = configMap.get(h.stockCode);
    const status = config?.holdingStatus || '持有';
    let dangerLevel: 'safe' | 'warning' | 'danger' = 'safe';
    if (status === '撤离') dangerLevel = 'danger';
    else if (status === '紧急') dangerLevel = 'warning';

    return {
      ...h,
      warningLine: config?.warningLine ? Number(config.warningLine) : undefined,
      withdrawalLine: config?.withdrawalLine ? Number(config.withdrawalLine) : undefined,
      holdingStatus: status,
      dangerLevel,
    };
  });
}

/**
 * 持仓查询控制器
 */
export const holdingController = {
  /**
   * GET /api/holdings
   * 查询当前持仓（基于快照数据）
   */
  async getHoldings(c: Context) {
    try {
      // 优先使用快照数据，无快照时回退到交易记录计算
      let holdings = await holdingService.calculateHoldingsFromSnapshots();
      if (!holdings.length) {
        holdings = await holdingService.calculateHoldings();
      }
      const enriched = await enrichHoldings(holdings);
      return c.json(success(enriched));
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
      const enriched = await enrichHoldings([holding]);
      return c.json(success(enriched[0]));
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

      // 优先从股池查询数据（stock_pool 包含预计算的完整字段）
      const db = getDb();
      const poolRecord = await db
        .select()
        .from(stockPool)
        .where(and(eq(stockPool.stockCode, stockCode), sql`${stockPool.deletedAt} IS NULL`))
        .limit(1);

      if (poolRecord.length > 0) {
        const p = poolRecord[0];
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
        }));
      }

      // fallback: 从 stop_loss_configs 读取（历史数据兼容）
      const configs = await db
        .select({
          warningLine: stopLossConfigs.warningLine,
          withdrawalLine: stopLossConfigs.withdrawalLine,
          holdingStatus: stopLossConfigs.holdingStatus,
        })
        .from(stopLossConfigs)
        .where(
          and(
            eq(stopLossConfigs.stockCode, stockCode),
            sql`${stopLossConfigs.deletedAt} IS NULL`
          )
        )
        .limit(1);

      const config = configs[0];
      const status = config?.holdingStatus || '持有';
      let dangerLevel: 'safe' | 'warning' | 'danger' = 'safe';
      if (status === '撤离') dangerLevel = 'danger';
      else if (status === '紧急') dangerLevel = 'warning';

      return c.json(success({
        ...holding,
        trades: tradesResult.list,
        highestProfit: Math.round(highestProfit * 100) / 100,
        currentDrawdown: Math.round(currentDrawdown * 100) / 100,
        warningLine: config?.warningLine ? Number(config.warningLine) : undefined,
        withdrawalLine: config?.withdrawalLine ? Number(config.withdrawalLine) : undefined,
        holdingStatus: status,
        dangerLevel,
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
      // 检查是否存在配置
      const existing = await db
        .select()
        .from(stopLossConfigs)
        .where(
          and(
            eq(stopLossConfigs.stockCode, stockCode),
            sql`${stopLossConfigs.deletedAt} IS NULL`
          )
        )
        .limit(1);

      if (existing.length > 0) {
        await db
          .update(stopLossConfigs)
          .set({ holdingStatus: body.holdingStatus, updatedAt: new Date() })
          .where(eq(stopLossConfigs.id, existing[0].id));
      } else {
        // 没有配置则创建新配置
        await db
          .insert(stopLossConfigs)
          .values({
            stockCode,
            holdingStatus: body.holdingStatus,
            isActive: true,
          });
      }

      logger.info(`更新持股状态: ${stockCode} → ${body.holdingStatus}`);
      return c.json(success({ stockCode, holdingStatus: body.holdingStatus }, '更新成功'));
    } catch (error: any) {
      logger.error('更新持股状态失败:', error.message);
      return c.json(fail(5000, '更新持股状态失败'));
    }
  },
};
