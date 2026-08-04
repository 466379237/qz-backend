import { eq, and, like, gte, lte, desc, asc, count, isNull, sql } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { trades, stockPool } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { tradingRoundService } from './tradingRound.service.js';
import type { CreateTradeDto, UpdateTradeDto } from '../types/index.js';

/**
 * 交易记录服务 — CRUD + 查询 + 轮次管理集成
 */
export class TradeService {

  /**
   * 创建交易记录（集成交易轮次管理）
   * 买入时：自动获取或创建活跃轮次，关联到交易记录
   * 卖出时：创建交易后检查持仓是否清零，清零则自动结束当前轮次
   */
  async createTrade(data: CreateTradeDto & { smsRecordId?: number; source?: string; parseConfidence?: number; parseStatus?: string; reason?: string }) {
    const db = getDb();
    let roundId: number | null = null;

    // 买入操作：获取或创建活跃轮次
    if (data.direction === 'BUY') {
      // 从 stock_pool 查询当前股票的 stockSource，传给轮次用于按来源统计历史盈亏
      let stockSource: string | undefined;
      const [poolRecord] = await db
        .select({ stockSource: stockPool.stockSource })
        .from(stockPool)
        .where(and(eq(stockPool.stockCode, data.stockCode), isNull(stockPool.deletedAt)))
        .limit(1);
      stockSource = poolRecord?.stockSource || undefined;

      const round = await tradingRoundService.getOrCreateActiveRound(
        data.stockCode,
        data.stockName || '',
        new Date(data.tradeDate),
        stockSource,
      );
      roundId = round.id;
      logger.info(`买入交易关联轮次: ${data.stockCode} 轮次ID=${roundId}, 第${round.roundNumber}轮, 来源=${stockSource || '未知'}`);
    }

    const result = await db
      .insert(trades)
      .values({
        uuid: generateUuid(),
        smsRecordId: data.smsRecordId || null,
        stockCode: data.stockCode,
        stockName: data.stockName || '',
        tradeType: data.direction,
        quantity: data.quantity,
        price: data.price.toString(),
        amount: (data.quantity * data.price).toFixed(2),
        tradeTime: new Date(data.tradeDate),
        source: data.source || 'manual',
        parseConfidence: data.parseConfidence?.toString() || null,
        parseStatus: (data.parseStatus as any) || 'SUCCESS',
        reason: data.reason || null,
        roundId: roundId,
      })
      .$returningId();

    const tradeId = result[0]?.id;
    logger.info(`交易记录已创建: id=${tradeId}, ${data.stockCode} ${data.direction} ${data.quantity}`);

    // 卖出操作：检查持仓是否清零，清零则结束当前轮次
    if (data.direction === 'SELL') {
      await this.checkAndCloseRound(data.stockCode, data.tradeDate);
    }

    return { id: tradeId, ...data, roundId };
  }

  /**
   * 检查持仓是否清零，清零则自动结束当前交易轮次
   * 卖出后调用：计算当前持仓数量，如果为0则结束轮次
   * @param stockCode 股票代码
   * @param tradeDate 交易日期
   */
  private async checkAndCloseRound(stockCode: string, tradeDate: string): Promise<void> {
    const db = getDb();

    // 计算当前持仓数量（买入总量 - 卖出总量）
    const holdingResult = await db
      .select({
        totalBuyQty: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN quantity ELSE 0 END)`,
        totalSellQty: sql<number>`SUM(CASE WHEN trade_type = 'SELL' THEN quantity ELSE 0 END)`,
        buyAmount: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN CAST(amount AS DECIMAL(12,2)) ELSE 0 END)`,
        sellAmount: sql<number>`SUM(CASE WHEN trade_type = 'SELL' THEN CAST(amount AS DECIMAL(12,2)) ELSE 0 END)`,
      })
      .from(trades)
      .where(and(eq(trades.stockCode, stockCode), isNull(trades.deletedAt)));

    const row = holdingResult[0];
    if (!row) return;

    const totalBuyQty = Number(row.totalBuyQty) || 0;
    const totalSellQty = Number(row.totalSellQty) || 0;
    const holdingQty = totalBuyQty - totalSellQty;

    // 持仓清零：结束当前轮次
    if (holdingQty <= 0) {
      const buyAmount = Number(row.buyAmount) || 0;
      const sellAmount = Number(row.sellAmount) || 0;
      const totalProfit = sellAmount - buyAmount;
      await tradingRoundService.closeRound(stockCode, new Date(tradeDate), totalProfit);
      logger.info(`持仓清零，已自动结束轮次: ${stockCode}, 盈亏=${totalProfit}`);
    }
  }

  /**
   * 查询交易记录（分页+筛选）
   */
  async getTrades(params: {
    page?: number;
    pageSize?: number;
    stockCode?: string;
    direction?: string;
    startDate?: string;
    endDate?: string;
    sortBy?: string;
    sortOrder?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const conditions = [isNull(trades.deletedAt)];
    if (params.stockCode) conditions.push(eq(trades.stockCode, params.stockCode));
    if (params.direction) conditions.push(eq(trades.tradeType, params.direction as any));
    if (params.startDate) conditions.push(gte(trades.tradeTime, new Date(params.startDate)));
    if (params.endDate) conditions.push(lte(trades.tradeTime, new Date(params.endDate)));

    const where = and(...conditions);
    const sortField = params.sortBy === 'tradeDate' ? trades.tradeTime : trades.tradeTime;
    const sortOrder = params.sortOrder === 'asc' ? asc(sortField) : desc(sortField);

    const totalResult = await db.select({ total: count() }).from(trades).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select()
      .from(trades)
      .where(where)
      .orderBy(sortOrder)
      .limit(pageSize)
      .offset(offset);

    return { list, total, page, pageSize };
  }

  /**
   * 查询当天交易记录
   */
  async getTodayTrades() {
    const db = getDb();
    const today = new Date().toISOString().slice(0, 10);
    const conditions = [
      isNull(trades.deletedAt),
      gte(trades.tradeTime, new Date(`${today} 00:00:00`)),
      lte(trades.tradeTime, new Date(`${today} 23:59:59`)),
    ];

    return db
      .select()
      .from(trades)
      .where(and(...conditions))
      .orderBy(desc(trades.tradeTime));
  }

  /**
   * 根据ID查询交易记录
   */
  async getTradeById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(trades)
      .where(and(eq(trades.id, id), isNull(trades.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 更新交易记录
   */
  async updateTrade(id: number, data: UpdateTradeDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.stockCode) updateData.stockCode = data.stockCode;
    if (data.stockName) updateData.stockName = data.stockName;
    if (data.direction) updateData.tradeType = data.direction;
    if (data.quantity) updateData.quantity = data.quantity;
    if (data.price) {
      updateData.price = data.price.toString();
      const current = await this.getTradeById(id);
      if (current) {
        const qty = data.quantity || current.quantity;
        updateData.amount = (qty * data.price).toFixed(2);
      }
    }
    if (data.tradeDate) updateData.tradeTime = data.tradeDate;
    if (data.reason !== undefined) updateData.reason = data.reason;

    await db.update(trades).set(updateData).where(eq(trades.id, id));
    logger.info(`交易记录已更新: id=${id}`);
    return this.getTradeById(id);
  }

  /**
   * 逻辑删除交易记录
   */
  async deleteTrade(id: number) {
    const db = getDb();
    await db
      .update(trades)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(eq(trades.id, id));
    return { id, deletedAt: new Date().toISOString() };
  }
}

export const tradeService = new TradeService();
