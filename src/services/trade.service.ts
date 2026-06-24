import { eq, and, like, gte, lte, desc, asc, count, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { trades } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateTradeDto, UpdateTradeDto } from '../types/index.js';

/**
 * 交易记录服务 — CRUD + 查询
 */
export class TradeService {

  /**
   * 创建交易记录
   */
  async createTrade(data: CreateTradeDto & { smsRecordId?: number; source?: string; parseConfidence?: number; parseStatus?: string }) {
    const db = getDb();
    const tradeTime = `${data.tradeDate} ${new Date().toTimeString().slice(0, 8)}`;

    const result = await db
      .insert(trades)
      .values({
        smsRecordId: data.smsRecordId || null,
        stockCode: data.stockCode,
        stockName: data.stockName || '',
        tradeType: data.direction,
        quantity: data.quantity,
        price: data.price.toString(),
        amount: (data.quantity * data.price).toFixed(2),
        tradeTime: data.tradeDate,
        source: data.source || 'manual',
        parseConfidence: data.parseConfidence?.toString() || null,
        parseStatus: (data.parseStatus as any) || 'SUCCESS',
      })
      .$returningId();

    const tradeId = result[0]?.id;
    logger.info(`交易记录已创建: id=${tradeId}, ${data.stockCode} ${data.direction} ${data.quantity}`);
    return { id: tradeId, ...data };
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
