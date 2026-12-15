import { eq, and, like, gte, lte, desc, asc, count, isNull, sql } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { toBeijingDateKey } from '../config/timezone.js';
import { getDb } from '../config/database.js';
import { trades, stockPool, watchlist } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { tradingRoundService } from './tradingRound.service.js';
import type { CreateTradeDto, UpdateTradeDto } from '../types/index.js';

/**
 * 交易记录服务 — CRUD + 查询 + 轮次管理集成
 */
export class TradeService {

  /**
   * 创建交易记录（集成交易轮次管理）
   */
  async createTrade(userId: number, data: CreateTradeDto & { smsRecordId?: number; source?: string; parseConfidence?: number; parseStatus?: string; reason?: string }) {
    const db = getDb();
    let roundId: number | null = null;

    if (data.direction === 'BUY') {
      let stockSource: string | undefined;
      const [poolRecord] = await db
        .select({ stockSource: stockPool.stockSource })
        .from(stockPool)
        .where(and(eq(stockPool.stockCode, data.stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
        .limit(1);
      stockSource = poolRecord?.stockSource || undefined;

      const round = await tradingRoundService.getOrCreateActiveRound(
        userId,
        data.stockCode,
        data.stockName || '',
        new Date(data.tradeDate),
        stockSource,
        data.strategyId,
      );
      roundId = round.id;
      logger.info(`买入交易关联轮次: ${data.stockCode} 轮次ID=${roundId}, 第${round.roundNumber}轮, 来源=${stockSource || '未知'}`);
    }

    const result = await db
      .insert(trades)
      .values({
        uuid: generateUuid(),
        userId,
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

    if (data.direction === 'BUY') {
      await this.removeWatchlistOnBuy(userId, data.stockCode, data.stockName || '');
      await this.checkAndCloseRound(userId, data.stockCode, data.tradeDate);
    } else if (data.direction === 'SELL') {
      await this.checkAndCloseRound(userId, data.stockCode, data.tradeDate);
    }

    return { id: tradeId, ...data, roundId };
  }

  /**
   * 关注股再次买入后自动移出关注列表（软删除，deletedBy='auto_buy' 可追溯）
   * 为什么捕获异常弱化：移除关注属于附带副作用，失败不应中断交易创建本身
   * 为什么删除全部状态：用户已买入持股，关注/持有/过去持有任一记录都不再需要，避免重复
   */
  private async removeWatchlistOnBuy(userId: number, stockCode: string, stockName: string): Promise<void> {
    const db = getDb();
    try {
      const result = await db
        .update(watchlist)
        .set({ deletedAt: new Date(), deletedBy: 'auto_buy', updatedAt: new Date() })
        .where(and(
          eq(watchlist.userId, userId),
          eq(watchlist.stockCode, stockCode),
          isNull(watchlist.deletedAt),
        ));
      const affected = Array.isArray(result) ? Number(result[0]?.affectedRows ?? result[0]?.changedRows ?? 0) : 0;
      if (affected > 0) {
        logger.info(`关注股已买入，自动移出关注列表: ${stockCode} ${stockName}`);
      }
    } catch (err: any) {
      logger.error(`买入后自动移出关注列表失败: ${stockCode}`, err?.message);
    }
  }

  /**
   * 检查持仓是否清零，清零则自动结束当前交易轮次
   */
  private async checkAndCloseRound(userId: number, stockCode: string, tradeDate: string): Promise<void> {
    const db = getDb();

    const holdingResult = await db
      .select({
        totalBuyQty: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN quantity ELSE 0 END)`,
        totalSellQty: sql<number>`SUM(CASE WHEN trade_type = 'SELL' THEN quantity ELSE 0 END)`,
        buyAmount: sql<number>`SUM(CASE WHEN trade_type = 'BUY' THEN CAST(amount AS DECIMAL(12,2)) ELSE 0 END)`,
        sellAmount: sql<number>`SUM(CASE WHEN trade_type = 'SELL' THEN CAST(amount AS DECIMAL(12,2)) ELSE 0 END)`,
      })
      .from(trades)
      .where(and(eq(trades.userId, userId), eq(trades.stockCode, stockCode), isNull(trades.deletedAt)));

    const row = holdingResult[0];
    if (!row) return;

    const totalBuyQty = Number(row.totalBuyQty) || 0;
    const totalSellQty = Number(row.totalSellQty) || 0;
    const holdingQty = totalBuyQty - totalSellQty;

    if (holdingQty <= 0) {
      const buyAmount = Number(row.buyAmount) || 0;
      const sellAmount = Number(row.sellAmount) || 0;
      const totalProfit = sellAmount - buyAmount;
      await tradingRoundService.closeRound(userId, stockCode, new Date(tradeDate), totalProfit);
      logger.info(`持仓清零，已自动结束轮次: ${stockCode}, 盈亏=${totalProfit}`);
    }
  }

  /**
   * 查询交易记录（分页+筛选）
   */
  async getTrades(userId: number, params: {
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

    const conditions = [eq(trades.userId, userId), isNull(trades.deletedAt)];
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
  async getTodayTrades(userId: number) {
    const db = getDb();
    const today = toBeijingDateKey(new Date());
    const conditions = [
      eq(trades.userId, userId),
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
  async getTradeById(userId: number, id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(trades)
      .where(and(eq(trades.id, id), eq(trades.userId, userId), isNull(trades.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 更新交易记录
   */
  async updateTrade(userId: number, id: number, data: UpdateTradeDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.stockCode) updateData.stockCode = data.stockCode;
    if (data.stockName) updateData.stockName = data.stockName;
    if (data.direction) updateData.tradeType = data.direction;
    if (data.quantity) updateData.quantity = data.quantity;
    if (data.price) {
      updateData.price = data.price.toString();
      const current = await this.getTradeById(userId, id);
      if (current) {
        const qty = data.quantity || current.quantity;
        updateData.amount = (qty * data.price).toFixed(2);
      }
    }
    if (data.tradeDate) updateData.tradeTime = data.tradeDate;
    if (data.reason !== undefined) updateData.reason = data.reason;

    await db.update(trades).set(updateData).where(and(eq(trades.id, id), eq(trades.userId, userId)));
    logger.info(`交易记录已更新: id=${id}`);
    return this.getTradeById(userId, id);
  }

  /**
   * 逻辑删除交易记录
   */
  async deleteTrade(userId: number, id: number) {
    const db = getDb();
    await db
      .update(trades)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(and(eq(trades.id, id), eq(trades.userId, userId)));
    return { id, deletedAt: new Date().toISOString() };
  }
}

export const tradeService = new TradeService();
