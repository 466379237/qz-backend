import { eq, and, isNull, desc } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { watchlist } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateWatchlistDto, UpdateWatchlistDto, PromoteDto } from '../types/index.js';

/**
 * 关注列表服务 — CRUD + 关注转持有
 */
export class WatchlistService {

  /**
   * 查询关注列表
   */
  async getList(status?: string, stockCode?: string) {
    const db = getDb();
    const conditions: any[] = [isNull(watchlist.deletedAt)];

    if (status) conditions.push(eq(watchlist.status, status));
    if (stockCode) conditions.push(eq(watchlist.stockCode, stockCode));

    return db
      .select()
      .from(watchlist)
      .where(and(...conditions))
      .orderBy(desc(watchlist.createdAt));
  }

  /**
   * 添加关注
   */
  async create(data: CreateWatchlistDto, userId: number) {
    const db = getDb();
    const result = await db
      .insert(watchlist)
      .values({
        uuid: generateUuid(),
        userId,
        stockCode: data.stockCode,
        stockName: data.stockName,
        source: data.source || 'MANUAL',
        sourceChannel: data.sourceChannel || null,
        sourceSignalId: data.sourceSignalId || null,
        note: data.note || null,
        status: 'WATCHING',
      })
      .$returningId();

    const id = result[0]?.id;
    logger.info(`关注已添加: id=${id}, ${data.stockCode} ${data.stockName}`);
    return { id, ...data };
  }

  /**
   * 编辑关注
   */
  async update(id: number, data: UpdateWatchlistDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.stockName !== undefined) updateData.stockName = data.stockName;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.status !== undefined) updateData.status = data.status;

    await db.update(watchlist)
      .set(updateData)
      .where(and(eq(watchlist.id, id), isNull(watchlist.deletedAt)));

    logger.info(`关注已更新: id=${id}`);
    return { id };
  }

  /**
   * 删除关注（软删除）
   */
  async remove(id: number) {
    const db = getDb();
    await db.update(watchlist)
      .set({ deletedAt: new Date(), deletedBy: 'user', updatedAt: new Date() })
      .where(eq(watchlist.id, id));

    logger.info(`关注已删除: id=${id}`);
  }

  /**
   * 关注转持有
   */
  async promoteToHolding(id: number, data: PromoteDto) {
    const db = getDb();
    await db.update(watchlist)
      .set({
        status: 'HOLDING',
        updatedAt: new Date(),
      })
      .where(and(eq(watchlist.id, id), isNull(watchlist.deletedAt)));

    logger.info(`关注转持有: id=${id}, ${data.tradeType} ${data.quantity}股 @${data.price}`);
    return { id };
  }
}

export const watchlistService = new WatchlistService();
