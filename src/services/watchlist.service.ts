import { eq, and, isNull, desc } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { watchlist, stockPrices } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateWatchlistDto, UpdateWatchlistDto, PromoteDto } from '../types/index.js';

/** 名称是否疑似乱码/问号占位 */
function isBrokenStockName(name: string): boolean {
  const s = String(name || '').trim();
  if (!s) return true;
  return s.includes('?') || s.includes('�');
}

/**
 * 关注列表服务 — CRUD + 关注转持有
 */
export class WatchlistService {

  /**
   * 查询关注列表
   */
  async getList(userId: number, status?: string, stockCode?: string) {
    const db = getDb();
    const conditions: any[] = [eq(watchlist.userId, userId), isNull(watchlist.deletedAt)];

    if (status) conditions.push(eq(watchlist.status, status));
    if (stockCode) conditions.push(eq(watchlist.stockCode, stockCode));

    return db
      .select()
      .from(watchlist)
      .where(and(...conditions))
      .orderBy(desc(watchlist.createdAt));
  }

  /** 从股价表解析证券名称 */
  private async resolveStockName(stockCode: string, fallbackName: string): Promise<string> {
    if (!isBrokenStockName(fallbackName)) return fallbackName.trim();
    const db = getDb();
    const [price] = await db
      .select({ stockName: stockPrices.stockName })
      .from(stockPrices)
      .where(eq(stockPrices.stockCode, stockCode))
      .limit(1);
    if (price?.stockName && !isBrokenStockName(price.stockName)) {
      return price.stockName.trim();
    }
    return fallbackName.trim() || stockCode;
  }

  /**
   * 添加关注（同用户同代码未删除时禁止重复）
   */
  async create(data: CreateWatchlistDto, userId: number) {
    const db = getDb();
    const stockCode = String(data.stockCode || '').trim();
    const stockName = await this.resolveStockName(stockCode, String(data.stockName || '').trim());

    const [existing] = await db
      .select({ id: watchlist.id })
      .from(watchlist)
      .where(and(
        eq(watchlist.userId, userId),
        eq(watchlist.stockCode, stockCode),
        isNull(watchlist.deletedAt),
      ))
      .limit(1);
    if (existing) {
      throw new Error(`该股票已在关注列表中（${stockCode}）`);
    }

    const evaluatedAt = data.evaluatedAt ? new Date(data.evaluatedAt) : (data.aiSummary || data.aiRaw ? new Date() : null);

    const result = await db
      .insert(watchlist)
      .values({
        uuid: generateUuid(),
        userId,
        stockCode,
        stockName,
        source: data.source || 'MANUAL',
        sourceChannel: data.sourceChannel || null,
        sourceSignalId: data.sourceSignalId || null,
        note: data.note || null,
        dkStatus: data.dkStatus || null,
        bollStatus: data.bollStatus || null,
        aiSummary: data.aiSummary || null,
        aiRaw: data.aiRaw || null,
        evaluatedAt,
        status: 'WATCHING',
      })
      .$returningId();

    const id = result[0]?.id;
    logger.info(`关注已添加: id=${id}, ${stockCode} ${stockName}`);
    return {
      id,
      stockCode,
      stockName,
      source: data.source || 'MANUAL',
      dkStatus: data.dkStatus || null,
      bollStatus: data.bollStatus || null,
      aiSummary: data.aiSummary || null,
    };
  }

  /**
   * 静默添加关注（已存在时跳过而非抛错）
   * 为什么单独提供：复盘清仓转入等批量场景中，"已关注"不应中断主流程
   *
   * 幂等语义：
   * - 不存在 → 新增（调用 create）
   * - 已存在且旧 status='HOLDING' → 因为调用方场景是清零转入，说明股票已清仓，
   *   需要 UPDATE status='PAST_HOLDING'，避免"持有"和"关注"状态冲突
   * - 已存在且 status=WATCHING/PAST_HOLDING → 直接返回不做改动
   */
  async createIfAbsent(data: CreateWatchlistDto, userId: number) {
    const db = getDb();
    const stockCode = String(data.stockCode || '').trim();

    const [existing] = await db
      .select({ id: watchlist.id, status: watchlist.status })
      .from(watchlist)
      .where(and(
        eq(watchlist.userId, userId),
        eq(watchlist.stockCode, stockCode),
        isNull(watchlist.deletedAt),
      ))
      .limit(1);

    if (existing) {
      // 旧记录显示为 HOLDING：此时调用方是清零转入场景，降级为过去持有
      if (existing.status === 'HOLDING') {
        await db
          .update(watchlist)
          .set({
            status: 'PAST_HOLDING',
            note: data.note || null,
            updatedAt: new Date(),
          })
          .where(eq(watchlist.id, existing.id));
        logger.info(`清零转入关注：watchlist ${existing.id} status HOLDING → PAST_HOLDING (${stockCode})`);
      }
      return { id: existing.id, stockCode, existed: true };
    }

    const created = await this.create(data, userId);
    return { id: created.id, stockCode, existed: false };
  }

  /**
   * 编辑关注
   */
  async update(userId: number, id: number, data: UpdateWatchlistDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.stockName !== undefined) updateData.stockName = data.stockName;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.status !== undefined) updateData.status = data.status;
    if (data.dkStatus !== undefined) updateData.dkStatus = data.dkStatus || null;
    if (data.bollStatus !== undefined) updateData.bollStatus = data.bollStatus || null;
    if (data.aiSummary !== undefined) updateData.aiSummary = data.aiSummary || null;
    if (data.aiRaw !== undefined) updateData.aiRaw = data.aiRaw || null;
    if (data.evaluatedAt !== undefined) {
      updateData.evaluatedAt = data.evaluatedAt ? new Date(data.evaluatedAt) : null;
    }

    await db.update(watchlist)
      .set(updateData)
      .where(and(eq(watchlist.id, id), eq(watchlist.userId, userId), isNull(watchlist.deletedAt)));

    logger.info(`关注已更新: id=${id}`);
    return { id };
  }

  /**
   * 删除关注（软删除）
   */
  async remove(userId: number, id: number) {
    const db = getDb();
    await db.update(watchlist)
      .set({ deletedAt: new Date(), deletedBy: 'user', updatedAt: new Date() })
      .where(and(eq(watchlist.id, id), eq(watchlist.userId, userId)));

    logger.info(`关注已删除: id=${id}`);
  }

  /**
   * 关注转持有
   */
  async promoteToHolding(userId: number, id: number, data: PromoteDto) {
    const db = getDb();
    await db.update(watchlist)
      .set({
        status: 'HOLDING',
        updatedAt: new Date(),
      })
      .where(and(eq(watchlist.id, id), eq(watchlist.userId, userId), isNull(watchlist.deletedAt)));

    logger.info(`关注转持有: id=${id}, ${data.tradeType} ${data.quantity}股 @${data.price}`);
    return { id };
  }
}

export const watchlistService = new WatchlistService();
