import { eq, and, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { watchlist } from '../db/schema.js';
import { tradeService } from './trade.service.js';
import { logger } from '../utils/logger.js';
import type { CreateWatchlistDto, UpdateWatchlistDto, PromoteDto } from '../types/index.js';

/**
 * 关注列表服务 — CRUD + 分组查询 + 转持有
 */
export class WatchlistService {

  /**
   * 查询关注列表
   */
  async getWatchlist(params: { status?: string; stockCode?: string }) {
    const db = getDb();
    const conditions = [isNull(watchlist.deletedAt)];
    if (params.status) conditions.push(eq(watchlist.status, params.status as any));
    if (params.stockCode) conditions.push(eq(watchlist.stockCode, params.stockCode));

    return db
      .select()
      .from(watchlist)
      .where(and(...conditions))
      .orderBy(watchlist.createdAt);
  }

  /**
   * 获取分组关注列表（三Tab数据）
   */
  async getGroupedWatchlist(userId: number = 1) {
    const db = getDb();
    const conditions = [eq(watchlist.userId, userId), isNull(watchlist.deletedAt)];

    const allItems = await db
      .select()
      .from(watchlist)
      .where(and(...conditions));

    return {
      holding: allItems.filter(i => i.status === 'HOLDING'),
      pastHolding: allItems.filter(i => i.status === 'PAST_HOLDING'),
      watching: allItems.filter(i => i.status === 'WATCHING'),
    };
  }

  /**
   * 新增关注股票
   */
  async createWatchlistItem(data: CreateWatchlistDto) {
    const db = getDb();

    const result = await db
      .insert(watchlist)
      .values({
        userId: 1, // MVP默认admin用户
        stockCode: data.stockCode,
        stockName: data.stockName,
        source: data.source || 'MANUAL',
        sourceChannel: data.sourceChannel || null,
        sourceSignalId: data.sourceSignalId || null,
        note: data.note || null,
      })
      .$returningId();

    const itemId = result[0]?.id;
    logger.info(`关注股票已添加: id=${itemId}, ${data.stockCode}`);
    return { id: itemId, ...data };
  }

  /**
   * 更新关注项
   */
  async updateWatchlistItem(id: number, data: UpdateWatchlistDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.stockName) updateData.stockName = data.stockName;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.status) updateData.status = data.status;

    await db
      .update(watchlist)
      .set(updateData)
      .where(and(eq(watchlist.id, id), isNull(watchlist.deletedAt)));

    return this.getWatchlistItemById(id);
  }

  /**
   * 获取单条关注
   */
  async getWatchlistItemById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(watchlist)
      .where(and(eq(watchlist.id, id), isNull(watchlist.deletedAt)))
      .limit(1);
    return result[0] || null;
  }

  /**
   * 删除关注
   */
  async deleteWatchlistItem(id: number) {
    const db = getDb();
    await db
      .update(watchlist)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(eq(watchlist.id, id));
    return { id, deletedAt: new Date().toISOString() };
  }

  /**
   * 关注转持有
   * 1. 创建Trade记录
   * 2. 更新watchlist状态为HOLDING，关联tradeId
   */
  async promoteToHolding(id: number, data: PromoteDto) {
    const db = getDb();
    const item = await this.getWatchlistItemById(id);

    if (!item) {
      throw new Error('关注记录不存在');
    }
    if (item.status !== 'WATCHING') {
      throw new Error('仅关注中的股票可转持有');
    }

    // 创建交易记录
    const tradeDate = data.tradeTime ? data.tradeTime.slice(0, 10) : new Date().toISOString().slice(0, 10);
    const trade = await tradeService.createTrade({
      stockCode: item.stockCode,
      stockName: item.stockName,
      direction: data.tradeType,
      quantity: data.quantity,
      price: data.price,
      tradeDate,
      source: 'watchlist_promote',
    });

    // 更新关注记录
    await db
      .update(watchlist)
      .set({
        status: 'HOLDING',
        promotedTradeId: trade.id,
        promotedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(watchlist.id, id));

    logger.info(`关注转持有: watchlistId=${id}, tradeId=${trade.id}`);

    return {
      tradeId: trade.id,
      watchlistId: id,
      message: '已创建买入交易并更新关注状态',
    };
  }
}

export const watchlistService = new WatchlistService();
