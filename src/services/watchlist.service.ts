import { eq, and, isNull, desc, inArray, or, ne } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { watchlist, stockPrices, stockAssessmentConditions, dataDicts } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { doTQuoteService } from './doTQuote.service.js';
import { WATCH_TAG_STOP_LOSS_BREAK } from '../constants/watchlistTag.js';
import type { CreateWatchlistDto, UpdateWatchlistDto, PromoteDto, WatchlistCategory } from '../types/index.js';

/** 关注列表状态枚举（与 schema 的 mysqlEnum('status', [...]) 保持一致） */
export type WatchlistStatus = 'WATCHING' | 'HOLDING' | 'EXITED';

/** 列表筛选：字符串=按 status 过滤（兼容旧调用）；对象=按用户可见分类过滤 */
export type WatchlistListFilter = WatchlistStatus | { category?: WatchlistCategory };

/** 运行时收窄：仅接受合法枚举值，非法/为空一律返回 undefined（脏参数不进 SQL） */
export function toWatchlistStatus(v: unknown): WatchlistStatus | undefined {
  return v === 'WATCHING' || v === 'HOLDING' || v === 'EXITED' ? v : undefined;
}

/** 运行时收窄：用户可见 4 类（旧 PAST_HOLDING 归入关注中） */
export function toWatchlistCategory(v: unknown): WatchlistCategory | undefined {
  const raw = String(v ?? '').trim();
  if (raw === 'WATCHING' || raw === 'HOLDING' || raw === 'EXITED' || raw === 'STOP_LOSS_BREAK') return raw;
  if (raw === 'PAST_HOLDING') return 'WATCHING';
  return undefined;
}

/**
 * 由 status + watchTag 派生用户可见分类（唯一事实来源）
 * 优先级：EXITED > HOLDING > STOP_LOSS_BREAK > WATCHING
 * 为什么持有优先：持仓股跌破止损时仍应显示「持有」，止损破位只作为标签，不覆盖持仓语义。
 */
export function deriveWatchCategory(row: { status?: string | null; watchTag?: string | null }): WatchlistCategory {
  if (String(row.status) === 'EXITED') return 'EXITED';
  if (String(row.status) === 'HOLDING') return 'HOLDING';
  if (String(row.watchTag || '') === WATCH_TAG_STOP_LOSS_BREAK) return 'STOP_LOSS_BREAK';
  return 'WATCHING';
}

/** 名称是否疑似乱码/问号占位 */
function isBrokenStockName(name: string): boolean {
  const s = String(name || '').trim();
  if (!s) return true;
  return s.includes('?') || s.includes('');
}

/** 关注股自动退出阈值：累计积分 <= -5 时置为 EXITED（保留记录，可在「已退出」分类查看） */
export const WATCH_EXIT_SCORE = -5;

/**
 * 关注列表服务 — CRUD + 关注转持有
 */
export class WatchlistService {

  /**
   * 查询关注列表
   * @param filter 字符串=按 status 过滤（兼容旧调用）；对象={category} 按用户可见分类过滤
   */
  async getList(userId: number, filter?: WatchlistListFilter, stockCode?: string, withQuote = false) {
    const db = getDb();
    const status = typeof filter === 'string' ? filter : undefined;
    const category = typeof filter === 'object' && filter ? filter.category : undefined;
    const conditions: any[] = [eq(watchlist.userId, userId), isNull(watchlist.deletedAt)];

    if (status) conditions.push(eq(watchlist.status, status));
    if (category === 'EXITED' || category === 'HOLDING') {
      conditions.push(eq(watchlist.status, category));
    } else if (category === 'STOP_LOSS_BREAK') {
      conditions.push(and(
        eq(watchlist.status, 'WATCHING'),
        eq(watchlist.watchTag, WATCH_TAG_STOP_LOSS_BREAK),
      ));
    } else if (category === 'WATCHING') {
      conditions.push(and(
        eq(watchlist.status, 'WATCHING'),
        or(isNull(watchlist.watchTag), ne(watchlist.watchTag, WATCH_TAG_STOP_LOSS_BREAK)),
      ));
    }
    if (stockCode) conditions.push(eq(watchlist.stockCode, stockCode));

    const rows = await db
      .select()
      .from(watchlist)
      .where(and(...conditions))
      .orderBy(desc(watchlist.createdAt));

    // 附带每只关注股的「符合」评估条件（关注/持有原因）及其字典标签
    if (!rows.length) return rows;
    const codes = [...new Set(rows.map(r => r.stockCode))];
    const condRows = await db
      .select({
        stockCode: stockAssessmentConditions.stockCode,
        conditionValue: stockAssessmentConditions.conditionValue,
      })
      .from(stockAssessmentConditions)
      .where(and(
        eq(stockAssessmentConditions.userId, userId),
        eq(stockAssessmentConditions.isMet, true),
        inArray(stockAssessmentConditions.stockCode, codes),
      ));

    // 按股票代码聚合符合条件值
    const condByCode: Record<string, string[]> = {};
    for (const c of condRows) {
      if (!condByCode[c.stockCode]) condByCode[c.stockCode] = [];
      condByCode[c.stockCode].push(c.conditionValue);
    }

    // 解析字典标签（缺失时回退条件值本身）
    const labelMap: Record<string, string> = {};
    const allValues = [...new Set(condRows.map(c => c.conditionValue))];
    if (allValues.length) {
      const dictRows = await db
        .select({ dictValue: dataDicts.dictValue, dictLabel: dataDicts.dictLabel })
        .from(dataDicts)
        .where(and(eq(dataDicts.dictKey, 'assessment_condition'), inArray(dataDicts.dictValue, allValues)));
      for (const d of dictRows) labelMap[d.dictValue] = d.dictLabel;
    }

    const mapped = rows.map(r => ({
      ...r,
      // 用户可见分类（唯一事实来源）：EXITED > HOLDING > STOP_LOSS_BREAK > WATCHING
      category: deriveWatchCategory(r),
      assessmentMet: (condByCode[r.stockCode] || []).map(v => ({ value: v, label: labelMap[v] || v })),
      // 行情默认空，仅在 withQuote=true 时回填（避免首页/复盘等既有调用被额外取价拖慢）
      currentPrice: null as number | null,
      priceDirection: null as 'up' | 'down' | 'flat' | null,
      changePct: null as number | null,
      fetchIntervalSec: null as number | null,
      divergence: null as 'top' | 'bottom' | null,
      quoteReason: 'not_applicable' as string,
      quoteTime: null as string | null,
    }));

    if (!withQuote || mapped.length === 0) return mapped;

    // 关注股票页需要与做T页一致的实时行情：复用同一取价服务（非交易时段零请求）
    const quoteMap = await doTQuoteService.getListQuotes(mapped.map((row) => row.stockCode));
    for (const row of mapped) {
      const quote = quoteMap.get(row.stockCode);
      if (!quote) continue;
      row.currentPrice = quote.currentPrice;
      row.priceDirection = quote.priceDirection;
      row.changePct = quote.changePct;
      row.fetchIntervalSec = quote.fetchIntervalSec;
      row.divergence = quote.divergence;
      row.quoteReason = quote.reason;
      row.quoteTime = quote.quoteTime;
    }
    return mapped;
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
      // 已退出（积分自动退出）的股票允许重新加入：回到关注中并重置积分/标识
      if (String((existing as any).status) === 'EXITED') {
        await db
          .update(watchlist)
          .set({
            status: 'WATCHING',
            watchScore: 0,
            watchTag: data.watchTag || null,
            note: data.note || null,
            updatedAt: new Date(),
          })
          .where(eq(watchlist.id, existing.id));
        logger.info(`关注重新加入: id=${existing.id}, ${stockCode} ${stockName}`);
        return {
          id: existing.id,
          stockCode,
          stockName,
          source: data.source || 'MANUAL',
          dkStatus: data.dkStatus || null,
          bollStatus: data.bollStatus || null,
          aiSummary: data.aiSummary || null,
        };
      }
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
        watchTag: data.watchTag || null,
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
   * - 已存在且旧 status='HOLDING' → 调用方场景是清零转入，说明已清仓，
   *   回归「关注中」状态（WATCHING），不再保留「曾持有」这种中间态
   * - 已存在且 status=WATCHING/EXITED → 直接返回不做改动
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
      // 已清仓的持仓股 / 已退出股：清零转入说明重新进入观察，回到关注中
      if (existing.status === 'HOLDING' || existing.status === 'EXITED') {
        const patch: Record<string, any> = {
          status: 'WATCHING',
          note: data.note || null,
          updatedAt: new Date(),
        };
        // 已退出股重新进入观察：积分从 0 重新累计
        if (existing.status === 'EXITED') patch.watchScore = 0;
        await db
          .update(watchlist)
          .set(patch)
          .where(eq(watchlist.id, existing.id));
        logger.info(`清零转入关注：watchlist ${existing.id} status ${existing.status} → WATCHING (${stockCode})`);
      }
      return { id: existing.id, stockCode, existed: true };
    }

    const created = await this.create(data, userId);
    return { id: created.id, stockCode, existed: false };
  }

  /**
   * 止损破位打标（复盘创建时调用）
   * 为什么单独提供：清零转入会把 HOLDING 拉回 WATCHING，
   * 而“跌破止损价”的股票可能仍在持仓中，不能破坏关注转持有的状态语义。
   *
   * 语义：
   * - 已存在（未软删）→ 仅更新 watchTag/note，不改 status；
   * - 不存在 → 新建为 WATCHING 并按 REVIEW 来源打标。
   */
  async upsertStopLossBreak(
    data: { stockCode: string; stockName: string; note?: string | null },
    userId: number,
  ) {
    const db = getDb();
    const stockCode = String(data.stockCode || '').trim();
    if (!stockCode) throw new Error('股票代码不能为空');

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
      await db
        .update(watchlist)
        .set({
          watchTag: WATCH_TAG_STOP_LOSS_BREAK,
          note: data.note || null,
          updatedAt: new Date(),
        })
        .where(eq(watchlist.id, existing.id));
      logger.info(`止损破位打标：watchlist ${existing.id} (${stockCode})`);
      return { id: existing.id, existed: true };
    }

    const created = await this.create({
      stockCode,
      stockName: data.stockName,
      source: 'REVIEW',
      note: data.note || null,
      watchTag: WATCH_TAG_STOP_LOSS_BREAK,
    }, userId);
    return { id: created.id, existed: false };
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
    // 累计积分：只写分数，不再派生关注级别（级别已从产品中移除）
    if (data.watchScore !== undefined) {
      const score = Number(data.watchScore);
      if (!Number.isFinite(score) || !Number.isInteger(score)) {
        throw new Error('watchScore 须为整数');
      }
      updateData.watchScore = score;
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
   * 应用关注股积分（每日复盘「关注股购入检查」确认时调用）
   * 规则：建议购入+1 / 观望0 / 不购入-1，累计到 watch_score；
   * 积分 <= WATCH_EXIT_SCORE(-5) 时置为 EXITED（不再软删除，用户可在「已退出」分类查看并重新关注）。
   * 仅对 status='WATCHING' 且未删除的记录生效。
   * @param userId 用户ID
   * @param deltas 每只关注股的积分增量 [{ watchlistId, delta }]
   * @returns { exited } 本次达标被自动退出的关注股列表 [{ stockCode, stockName, score }]
   */
  async applyDecisionScores(
    userId: number,
    deltas: Array<{ watchlistId: number; delta: number }>,
  ): Promise<{ exited: Array<{ stockCode: string; stockName: string; score: number }> }> {
    const db = getDb();
    const exited: Array<{ stockCode: string; stockName: string; score: number }> = [];
    for (const { watchlistId, delta } of deltas) {
      const [row] = await db
        .select()
        .from(watchlist)
        .where(and(
          eq(watchlist.id, watchlistId),
          eq(watchlist.userId, userId),
          eq(watchlist.status, 'WATCHING'),
          isNull(watchlist.deletedAt),
        ))
        .limit(1);
      if (!row) continue;
      const newScore = (Number(row.watchScore) || 0) + (Number(delta) || 0);
      if (newScore <= WATCH_EXIT_SCORE) {
        // 自动退出：保留记录并置 EXITED，前端「已退出」分类可见、可重新关注
        await db
          .update(watchlist)
          .set({
            status: 'EXITED',
            watchScore: newScore,
            deletedAt: null,
            deletedBy: null,
            updatedAt: new Date(),
          })
          .where(eq(watchlist.id, watchlistId));
        exited.push({ stockCode: row.stockCode, stockName: row.stockName, score: newScore });
        logger.info(`关注股积分达 ${WATCH_EXIT_SCORE} 自动退出: watchlist=${watchlistId}, ${row.stockCode} ${row.stockName}`);
      } else {
        await db
          .update(watchlist)
          .set({
            watchScore: newScore,
            updatedAt: new Date(),
          })
          .where(eq(watchlist.id, watchlistId));
        logger.info(`关注股积分更新: watchlist=${watchlistId}, ${row.stockCode} score=${newScore}`);
      }
    }
    return { exited };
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
