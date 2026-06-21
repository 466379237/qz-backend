import { eq, and, like, gte, lte, desc, count, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { signals } from '../db/schema.js';
import { logger } from '../utils/logger.js';

/**
 * 信号记录服务 — CRUD + 信号交易关联
 */
export class SignalService {

  /**
   * 创建信号记录
   */
  async createSignal(data: {
    smsRecordId: number;
    sourceName: string;
    sourcePhone: string;
    stockCode: string;
    stockName: string;
    signalType: string;
    suggestedPrice?: number;
    signalTime: string;
    parseConfidence?: number;
  }) {
    const db = getDb();
    const result = await db
      .insert(signals)
      .values({
        smsRecordId: data.smsRecordId,
        sourceName: data.sourceName,
        sourcePhone: data.sourcePhone,
        stockCode: data.stockCode,
        stockName: data.stockName,
        signalType: data.signalType as any,
        suggestedPrice: data.suggestedPrice ? data.suggestedPrice.toString() : null,
        signalTime: data.signalTime,
        parseConfidence: (data.parseConfidence || 0.8).toString(),
      })
      .$returningId();

    const signalId = result[0]?.id;
    logger.info(`信号记录已创建: id=${signalId}, ${data.stockCode} ${data.signalType}`);
    return { id: signalId, ...data };
  }

  /**
   * 查询信号列表（分页+筛选）
   */
  async getSignals(params: {
    page?: number;
    pageSize?: number;
    sourceName?: string;
    signalType?: string;
    stockCode?: string;
    startDate?: string;
    endDate?: string;
    sortBy?: string;
    sortOrder?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const conditions = [isNull(signals.deletedAt)];
    if (params.sourceName) conditions.push(eq(signals.sourceName, params.sourceName));
    if (params.signalType) conditions.push(eq(signals.signalType, params.signalType as any));
    if (params.stockCode) conditions.push(eq(signals.stockCode, params.stockCode));
    if (params.startDate) conditions.push(gte(signals.signalTime, params.startDate));
    if (params.endDate) conditions.push(lte(signals.signalTime, params.endDate));

    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(signals).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select()
      .from(signals)
      .where(where)
      .orderBy(desc(signals.signalTime))
      .limit(pageSize)
      .offset(offset);

    return { list, total, page, pageSize };
  }

  /**
   * 查询单条信号
   */
  async getSignalById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(signals)
      .where(and(eq(signals.id, id), isNull(signals.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 信号-交易关联
   */
  async linkToTrade(signalId: number, tradeId: number) {
    const db = getDb();
    await db
      .update(signals)
      .set({
        followed: true,
        relatedTradeId: tradeId,
        updatedAt: new Date(),
      })
      .where(eq(signals.id, signalId));
    logger.info(`信号已关联交易: signalId=${signalId}, tradeId=${tradeId}`);
  }

  /**
   * 逻辑删除信号
   */
  async deleteSignal(id: number) {
    const db = getDb();
    await db
      .update(signals)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(eq(signals.id, id));
    return { id, deletedAt: new Date().toISOString() };
  }
}

export const signalService = new SignalService();
