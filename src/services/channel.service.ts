import { eq, and, isNull, like, desc, asc, count, inArray, ne, sql } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import {
  channels,
  channelStocks,
  watchlist,
  stockPool,
  tradingRounds,
  clearedHoldingsHistory,
} from '../db/schema.js';
import { watchlistService } from './watchlist.service.js';
import { stockLookupService } from '../modules/data-fetch/providers/stockLookup.provider.js';
import { logger } from '../utils/logger.js';
import type {
  CreateChannelDto,
  UpdateChannelDto,
  SaveChannelStockDto,
  PromoteBatchDto,
} from '../types/index.js';

/**
 * 判断渠道商股票名称是否需要解析兜底：
 * 空值 / 与代码相同 / 纯数字（疑似把代码当名称填） / 交易所前缀+代码（如 sh601100， secid 格式粘贴到名称） / 乱码占位（?、�）
 */
function needsStockNameResolve(name: string, stockCode: string): boolean {
  const s = String(name || '').trim();
  if (!s) return true;
  if (s === stockCode) return true;
  if (/^\d+$/.test(s)) return true;
  // 兼容 sh601100/sz000001/bj430047 这类把交易所 secid 当名称存入的脏数据
  if (/^(sh|sz|bj)\d{6}$/i.test(s)) return true;
  return s.includes('?') || s.includes('�');
}

/**
 * 渠道商服务 — 渠道商 CRUD + 渠道商股票维护 + 纳入关注股票
 * 参照 conceptBoardService 父子表模式；纳入关注复用 watchlistService.create
 */
export class ChannelService {
  /** 批量统计各渠道商股票数量 */
  private async countStocksByChannelIds(userId: number, channelIds: number[]): Promise<Map<number, number>> {
    const map = new Map<number, number>();
    if (!channelIds.length) return map;
    const db = getDb();
    const rows = await db
      .select({
        channelId: channelStocks.channelId,
        stockCount: count(),
      })
      .from(channelStocks)
      .where(and(
        eq(channelStocks.userId, userId),
        inArray(channelStocks.channelId, channelIds),
        isNull(channelStocks.deletedAt),
      ))
      .groupBy(channelStocks.channelId);
    for (const row of rows) {
      map.set(row.channelId, Number(row.stockCount) || 0);
    }
    return map;
  }

  /**
   * 批量统计各渠道商盈亏
   * 查询 stock_pool（当前持仓未实现盈亏）+ trading_rounds（已结束轮次已实现盈亏）
   * + cleared_holdings_history（清仓历史已实现盈亏）
   * 按 channel → stock_code 聚合，复用 holdingService.getSourceStats 的计算口径（三数据源求和）
   */
  private async enrichWithPnl(userId: number, channelIds: number[]) {
    const result = new Map<number, { currentPnl: number; realizedPnl: number; totalPnl: number; holdingCount: number }>();
    if (!channelIds.length) return result;

    const db = getDb();

    // 1. 获取各渠道商的股票代码（去重）
    const stockRows = await db
      .select({
        channelId: channelStocks.channelId,
        stockCode: channelStocks.stockCode,
      })
      .from(channelStocks)
      .where(and(
        eq(channelStocks.userId, userId),
        inArray(channelStocks.channelId, channelIds),
        isNull(channelStocks.deletedAt),
      ));

    if (!stockRows.length) {
      for (const id of channelIds) result.set(id, { currentPnl: 0, realizedPnl: 0, totalPnl: 0, holdingCount: 0 });
      return result;
    }

    // 渠道商 → 股票代码集合
    const channelStocksMap = new Map<number, Set<string>>();
    const allCodes = new Set<string>();
    for (const row of stockRows) {
      const codes = channelStocksMap.get(row.channelId) || new Set();
      codes.add(row.stockCode);
      channelStocksMap.set(row.channelId, codes);
      allCodes.add(row.stockCode);
    }

    // 初始化（防止无持仓数据的渠道商返回 undefined）
    for (const id of channelIds) {
      result.set(id, { currentPnl: 0, realizedPnl: 0, totalPnl: 0, holdingCount: 0 });
    }

    const codeList = Array.from(allCodes);
    if (!codeList.length) return result;

    // 2. 查询 stock_pool 当前持仓盈亏（按 stock_code 聚合，仅持仓中 quantity > 0）
    const currentRows = await db
      .select({
        stockCode: stockPool.stockCode,
        pnl: sql<number>`COALESCE(SUM(CAST(${stockPool.unrealizedPnl} AS DECIMAL(14,2))), 0)`,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        sql`${stockPool.stockCode} IN (${sql.join(codeList.map(c => sql`${c}`), sql`,`)})`,
        sql`${stockPool.quantity} > 0`,
        isNull(stockPool.deletedAt),
      ))
      .groupBy(stockPool.stockCode);

    const currentPnlMap = new Map<string, number>();
    for (const row of currentRows) {
      currentPnlMap.set(row.stockCode, Number(row.pnl) || 0);
    }

    // 3. 查询 trading_rounds 已结束轮次盈亏（按 stock_code 聚合）
    const closedRows = await db
      .select({
        stockCode: tradingRounds.stockCode,
        pnl: sql<number>`COALESCE(SUM(CAST(${tradingRounds.totalProfit} AS DECIMAL(12,2))), 0)`,
      })
      .from(tradingRounds)
      .where(and(
        eq(tradingRounds.userId, userId),
        sql`${tradingRounds.stockCode} IN (${sql.join(codeList.map(c => sql`${c}`), sql`,`)})`,
        eq(tradingRounds.status, 'CLOSED'),
        isNull(tradingRounds.deletedAt),
      ))
      .groupBy(tradingRounds.stockCode);

    const closedPnlMap = new Map<string, number>();
    for (const row of closedRows) {
      closedPnlMap.set(row.stockCode, Number(row.pnl) || 0);
    }

    // 4. 查询 cleared_holdings_history 清仓历史已实现盈亏（按 stock_code 聚合）
    //    渠道商股票清仓后的盈亏落在此表，与 getSourceStats 口径保持一致，否则已实现盈亏会漏计为 0
    const clearedRows = await db
      .select({
        stockCode: clearedHoldingsHistory.stockCode,
        pnl: sql<number>`COALESCE(SUM(CAST(${clearedHoldingsHistory.unrealizedPnl} AS DECIMAL(14,2))), 0)`,
      })
      .from(clearedHoldingsHistory)
      .where(and(
        eq(clearedHoldingsHistory.userId, userId),
        sql`${clearedHoldingsHistory.stockCode} IN (${sql.join(codeList.map(c => sql`${c}`), sql`,`)})`,
        isNull(clearedHoldingsHistory.deletedAt),
      ))
      .groupBy(clearedHoldingsHistory.stockCode);

    const clearedPnlMap = new Map<string, number>();
    for (const row of clearedRows) {
      clearedPnlMap.set(row.stockCode, Number(row.pnl) || 0);
    }

    // 5. 按渠道商聚合
    for (const [channelId, codes] of channelStocksMap) {
      let currentPnl = 0;
      let realizedPnl = 0;
      let holdingCount = 0;
      for (const code of codes) {
        const cp = currentPnlMap.get(code);
        if (cp !== undefined) {
          currentPnl += cp;
          holdingCount += 1;
        }
        realizedPnl += closedPnlMap.get(code) || 0;
        realizedPnl += clearedPnlMap.get(code) || 0;
      }
      result.set(channelId, {
        currentPnl: Math.round(currentPnl * 100) / 100,
        realizedPnl: Math.round(realizedPnl * 100) / 100,
        totalPnl: Math.round((currentPnl + realizedPnl) * 100) / 100,
        holdingCount,
      });
    }

    return result;
  }

  /**
   * 分页列表（含股票数量）
   */
  async getList(
    userId: number,
    params: { page?: number; pageSize?: number; name?: string; enabled?: string } = {},
  ) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 10;
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [eq(channels.userId, userId), isNull(channels.deletedAt)];
    if (params.name) conditions.push(like(channels.name, `%${params.name}%`));
    if (params.enabled !== undefined && params.enabled !== '') {
      conditions.push(eq(channels.enabled, params.enabled === 'true' || params.enabled === '1'));
    }

    const whereClause = and(...conditions);

    const [totalRow] = await db
      .select({ total: count() })
      .from(channels)
      .where(whereClause);

    const rows = await db
      .select({
        id: channels.id,
        uuid: channels.uuid,
        name: channels.name,
        enabled: channels.enabled,
        remark: channels.remark,
        createdAt: channels.createdAt,
        updatedAt: channels.updatedAt,
      })
      .from(channels)
      .where(whereClause)
      .orderBy(desc(channels.updatedAt))
      .limit(pageSize)
      .offset(offset);

    const countMap = await this.countStocksByChannelIds(userId, rows.map((r) => r.id));
    const pnlMap = await this.enrichWithPnl(userId, rows.map((r) => r.id));
    const list = rows.map((r) => ({
      ...r,
      stockCount: countMap.get(r.id) ?? 0,
      currentPnl: pnlMap.get(r.id)?.currentPnl ?? 0,
      realizedPnl: pnlMap.get(r.id)?.realizedPnl ?? 0,
      totalPnl: pnlMap.get(r.id)?.totalPnl ?? 0,
      holdingCount: pnlMap.get(r.id)?.holdingCount ?? 0,
    }));

    return {
      list,
      total: totalRow?.total ?? 0,
      page,
      pageSize,
    };
  }

  /**
   * 渠道商下拉选项（轻量投影）
   * 聊天确认表单 / 路由目录只需要 id + 名称，不能复用 getList（它会算股票数与盈亏，多跑几条聚合）。
   */
  async listOptions(userId: number, limit = 200) {
    const db = getDb();
    return db
      .select({
        id: channels.id,
        name: channels.name,
        enabled: channels.enabled,
      })
      .from(channels)
      .where(and(eq(channels.userId, userId), isNull(channels.deletedAt)))
      .orderBy(asc(channels.name))
      .limit(limit);
  }

  /** 按 ID 获取渠道商（含股票数） */
  async getById(userId: number, id: number) {
    const db = getDb();
    const [row] = await db
      .select({
        id: channels.id,
        uuid: channels.uuid,
        name: channels.name,
        enabled: channels.enabled,
        remark: channels.remark,
        createdAt: channels.createdAt,
        updatedAt: channels.updatedAt,
      })
      .from(channels)
      .where(and(
        eq(channels.id, id),
        eq(channels.userId, userId),
        isNull(channels.deletedAt),
      ))
      .limit(1);
    if (!row) return null;
    const countMap = await this.countStocksByChannelIds(userId, [id]);
    return {
      ...row,
      stockCount: countMap.get(id) ?? 0,
    };
  }

  /** 同用户未删渠道商名是否已存在（excludeId 用于更新时排除自身） */
  private async findDuplicateName(userId: number, name: string, excludeId?: number) {
    const db = getDb();
    const conditions: any[] = [
      eq(channels.userId, userId),
      eq(channels.name, name),
      isNull(channels.deletedAt),
    ];
    if (excludeId != null) {
      conditions.push(ne(channels.id, excludeId));
    }
    const [row] = await db
      .select({ id: channels.id })
      .from(channels)
      .where(and(...conditions))
      .limit(1);
    return row || null;
  }

  /** 创建渠道商 */
  async create(userId: number, data: CreateChannelDto) {
    const name = String(data.name || '').trim();
    if (!name) throw new Error('渠道商名称不能为空');

    const dup = await this.findDuplicateName(userId, name);
    if (dup) throw new Error(`渠道商「${name}」已存在`);

    const db = getDb();
    const result = await db
      .insert(channels)
      .values({
        uuid: generateUuid(),
        userId,
        name,
        enabled: data.enabled !== undefined ? data.enabled : true,
        remark: data.remark?.trim() || null,
      })
      .$returningId();

    const id = result[0]?.id;
    logger.info(`渠道商已创建: id=${id}, name=${name}`);
    return this.getById(userId, id!);
  }

  /** 更新渠道商 */
  async update(userId: number, id: number, data: UpdateChannelDto) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('渠道商不存在');

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.name !== undefined) {
      const name = String(data.name || '').trim();
      if (!name) throw new Error('渠道商名称不能为空');
      const dup = await this.findDuplicateName(userId, name, id);
      if (dup) throw new Error(`渠道商「${name}」已存在`);
      updateData.name = name;
    }
    if (data.enabled !== undefined) {
      updateData.enabled = data.enabled;
    }
    if (data.remark !== undefined) {
      updateData.remark = data.remark?.trim() || null;
    }

    const db = getDb();
    await db
      .update(channels)
      .set(updateData)
      .where(and(eq(channels.id, id), eq(channels.userId, userId)));

    return this.getById(userId, id);
  }

  /** 软删渠道商 + 关联软删其下股票 */
  async delete(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('渠道商不存在');

    const db = getDb();
    const now = new Date();
    // 软删渠道商
    await db
      .update(channels)
      .set({ deletedAt: now, deletedBy: 'user', updatedAt: now })
      .where(and(eq(channels.id, id), eq(channels.userId, userId)));
    // 关联软删其下未删股票
    await db
      .update(channelStocks)
      .set({ deletedAt: now, deletedBy: 'user', updatedAt: now })
      .where(and(
        eq(channelStocks.channelId, id),
        eq(channelStocks.userId, userId),
        isNull(channelStocks.deletedAt),
      ));

    logger.info(`渠道商已删除(含其下股票): id=${id}`);
    return { id };
  }

  /** 启停切换 */
  async toggleEnabled(userId: number, id: number) {
    const existing = await this.getById(userId, id);
    if (!existing) throw new Error('渠道商不存在');

    const db = getDb();
    const next = !existing.enabled;
    await db
      .update(channels)
      .set({ enabled: next, updatedAt: new Date() })
      .where(and(eq(channels.id, id), eq(channels.userId, userId)));

    logger.info(`渠道商启停切换: id=${id}, enabled=${next}`);
    return { id, enabled: next };
  }

  /** 渠道商股票列表 */
  async getStocks(userId: number, channelId: number) {
    const channel = await this.getById(userId, channelId);
    if (!channel) throw new Error('渠道商不存在');

    const db = getDb();
    return db
      .select({
        id: channelStocks.id,
        uuid: channelStocks.uuid,
        channelId: channelStocks.channelId,
        stockCode: channelStocks.stockCode,
        stockName: channelStocks.stockName,
        buyRange: channelStocks.buyRange,
        stopLossRange: channelStocks.stopLossRange,
        position: channelStocks.position,
        note: channelStocks.note,
        syncedAt: channelStocks.syncedAt,
        createdAt: channelStocks.createdAt,
        updatedAt: channelStocks.updatedAt,
      })
      .from(channelStocks)
      .where(and(
        eq(channelStocks.channelId, channelId),
        eq(channelStocks.userId, userId),
        isNull(channelStocks.deletedAt),
      ))
      .orderBy(desc(channelStocks.createdAt));
  }

  /**
   * 解析股票名称兜底：用户填写的名称疑似代码/乱码/为空时，用代码反查真实名称
   * （本地行情表 → 代码/名称互查），避免出现「名称列存的是代码」这类脏数据
   */
  private async resolveStockName(stockCode: string, submittedName: string): Promise<string> {
    const name = String(submittedName || '').trim();
    if (!needsStockNameResolve(name, stockCode)) return name;
    const resolved = await stockLookupService.resolveNameByCode(stockCode);
    if (resolved) return resolved;
    // 兜底链也无有效名称时，退回用户提交值（空串交由外层校验拦截）
    return name;
  }

  /** 添加渠道商股票（同渠道商同代码未删去重） */
  async addStock(userId: number, channelId: number, data: SaveChannelStockDto) {
    const channel = await this.getById(userId, channelId);
    if (!channel) throw new Error('渠道商不存在');

    const stockCode = String(data.stockCode || '').trim();
    // 名称做兜底解析：防止把代码/乱码当名称存库
    const stockName = await this.resolveStockName(stockCode, String(data.stockName || '').trim());
    if (!stockCode || !stockName) throw new Error('股票代码和名称不能为空');

    const db = getDb();
    const [dup] = await db
      .select({ id: channelStocks.id })
      .from(channelStocks)
      .where(and(
        eq(channelStocks.channelId, channelId),
        eq(channelStocks.stockCode, stockCode),
        eq(channelStocks.userId, userId),
        isNull(channelStocks.deletedAt),
      ))
      .limit(1);
    if (dup) throw new Error(`股票 ${stockCode} 已存在于该渠道商`);

    const result = await db
      .insert(channelStocks)
      .values({
        uuid: generateUuid(),
        channelId,
        userId,
        stockCode,
        stockName,
        buyRange: data.buyRange?.trim() || null,
        stopLossRange: data.stopLossRange?.trim() || null,
        position: data.position?.trim() || null,
        note: data.note?.trim() || null,
      })
      .$returningId();

    // 触碰渠道商更新时间
    await db
      .update(channels)
      .set({ updatedAt: new Date() })
      .where(eq(channels.id, channelId));

    const id = result[0]?.id;
    logger.info(`渠道商股票已添加: channelId=${channelId}, id=${id}, ${stockCode}`);
    const [row] = await db
      .select({
        id: channelStocks.id,
        uuid: channelStocks.uuid,
        channelId: channelStocks.channelId,
        stockCode: channelStocks.stockCode,
        stockName: channelStocks.stockName,
        buyRange: channelStocks.buyRange,
        stopLossRange: channelStocks.stopLossRange,
        position: channelStocks.position,
        note: channelStocks.note,
        syncedAt: channelStocks.syncedAt,
        createdAt: channelStocks.createdAt,
        updatedAt: channelStocks.updatedAt,
      })
      .from(channelStocks)
      .where(eq(channelStocks.id, id!))
      .limit(1);
    return row;
  }

  /** 更新渠道商股票 */
  async updateStock(
    userId: number,
    channelId: number,
    stockId: number,
    data: Partial<SaveChannelStockDto>,
  ) {
    const channel = await this.getById(userId, channelId);
    if (!channel) throw new Error('渠道商不存在');

    const db = getDb();
    const [existing] = await db
      .select({ id: channelStocks.id, stockCode: channelStocks.stockCode })
      .from(channelStocks)
      .where(and(
        eq(channelStocks.id, stockId),
        eq(channelStocks.channelId, channelId),
        eq(channelStocks.userId, userId),
        isNull(channelStocks.deletedAt),
      ))
      .limit(1);
    if (!existing) throw new Error('渠道商股票不存在');

    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.stockCode !== undefined) {
      const stockCode = String(data.stockCode || '').trim();
      if (!stockCode) throw new Error('股票代码不能为空');
      if (stockCode !== existing.stockCode) {
        const [dup] = await db
          .select({ id: channelStocks.id })
          .from(channelStocks)
          .where(and(
            eq(channelStocks.channelId, channelId),
            eq(channelStocks.stockCode, stockCode),
            eq(channelStocks.userId, userId),
            isNull(channelStocks.deletedAt),
          ))
          .limit(1);
        if (dup) throw new Error(`股票 ${stockCode} 已存在于该渠道商`);
      }
      updateData.stockCode = stockCode;
    }
    if (data.stockName !== undefined) {
      // 名称兜底解析：与 addStock 行为一致，防止用户把代码/乱码/空串当名称写入
      // 代码优先用本次同步更新的 stockCode，未变更则沿用已有代码
      const effectiveCode = (data.stockCode !== undefined
        ? String(data.stockCode || '').trim()
        : existing.stockCode) || existing.stockCode;
      const stockName = await this.resolveStockName(
        effectiveCode,
        String(data.stockName || '').trim(),
      );
      if (!stockName) throw new Error('股票名称不能为空');
      updateData.stockName = stockName;
    }
    if (data.buyRange !== undefined) updateData.buyRange = data.buyRange?.trim() || null;
    if (data.stopLossRange !== undefined) updateData.stopLossRange = data.stopLossRange?.trim() || null;
    if (data.position !== undefined) updateData.position = data.position?.trim() || null;
    if (data.note !== undefined) updateData.note = data.note?.trim() || null;

    await db
      .update(channelStocks)
      .set(updateData)
      .where(eq(channelStocks.id, stockId));

    await db
      .update(channels)
      .set({ updatedAt: new Date() })
      .where(eq(channels.id, channelId));

    const [row] = await db
      .select({
        id: channelStocks.id,
        uuid: channelStocks.uuid,
        channelId: channelStocks.channelId,
        stockCode: channelStocks.stockCode,
        stockName: channelStocks.stockName,
        buyRange: channelStocks.buyRange,
        stopLossRange: channelStocks.stopLossRange,
        position: channelStocks.position,
        note: channelStocks.note,
        syncedAt: channelStocks.syncedAt,
        createdAt: channelStocks.createdAt,
        updatedAt: channelStocks.updatedAt,
      })
      .from(channelStocks)
      .where(eq(channelStocks.id, stockId))
      .limit(1);
    return row;
  }

  /** 删除渠道商股票（软删） */
  async deleteStock(userId: number, channelId: number, stockId: number) {
    const channel = await this.getById(userId, channelId);
    if (!channel) throw new Error('渠道商不存在');

    const db = getDb();
    const [existing] = await db
      .select({ id: channelStocks.id })
      .from(channelStocks)
      .where(and(
        eq(channelStocks.id, stockId),
        eq(channelStocks.channelId, channelId),
        eq(channelStocks.userId, userId),
        isNull(channelStocks.deletedAt),
      ))
      .limit(1);
    if (!existing) throw new Error('渠道商股票不存在');

    await db
      .update(channelStocks)
      .set({ deletedAt: new Date(), deletedBy: 'user', updatedAt: new Date() })
      .where(eq(channelStocks.id, stockId));

    await db
      .update(channels)
      .set({ updatedAt: new Date() })
      .where(eq(channels.id, channelId));

    return { id: stockId };
  }

  /**
   * 纳入关注股票（单条）
   * 复用 watchlistService.create 写入关注列表，sourceChannel 标记来源渠道商；
   * 若 watchlist 已存在该股票则不重复创建，仅标记 syncedAt
   */
  async promoteStockToWatchlist(userId: number, channelId: number, stockId: number) {
    const channel = await this.getById(userId, channelId);
    if (!channel) throw new Error('渠道商不存在');

    const db = getDb();
    const [stock] = await db
      .select({
        id: channelStocks.id,
        stockCode: channelStocks.stockCode,
        stockName: channelStocks.stockName,
        buyRange: channelStocks.buyRange,
        stopLossRange: channelStocks.stopLossRange,
        position: channelStocks.position,
        note: channelStocks.note,
      })
      .from(channelStocks)
      .where(and(
        eq(channelStocks.id, stockId),
        eq(channelStocks.channelId, channelId),
        eq(channelStocks.userId, userId),
        isNull(channelStocks.deletedAt),
      ))
      .limit(1);
    if (!stock) throw new Error('渠道商股票不存在');

    // 组装纳入备注：拼接渠道商建议信息
    const parts: string[] = [`渠道商：${channel.name}`];
    if (stock.buyRange) parts.push(`建议买入：${stock.buyRange}`);
    if (stock.stopLossRange) parts.push(`止损：${stock.stopLossRange}`);
    if (stock.position) parts.push(`仓位：${stock.position}`);
    if (stock.note) parts.push(stock.note);
    const promoteNote = parts.join('；');

    // 先查 watchlist 是否已存在同用户同代码未删记录
    const [existingWatch] = await db
      .select({ id: watchlist.id })
      .from(watchlist)
      .where(and(
        eq(watchlist.userId, userId),
        eq(watchlist.stockCode, stock.stockCode),
        isNull(watchlist.deletedAt),
      ))
      .limit(1);

    let watchlistExisted = false;
    if (!existingWatch) {
      // 不存在则创建关注记录
      // 注意：create 签名是 (data, userId)，参数顺序不能颠倒
      await watchlistService.create({
        stockCode: stock.stockCode,
        stockName: stock.stockName,
        source: 'MANUAL',
        sourceChannel: channel.name,
        note: promoteNote,
      }, userId);
    } else {
      // 已存在则不重复创建
      watchlistExisted = true;
    }

    // 标记 channelStock.syncedAt
    await db
      .update(channelStocks)
      .set({ syncedAt: new Date(), updatedAt: new Date() })
      .where(eq(channelStocks.id, stockId));

    logger.info(`渠道商股票纳入关注: channelId=${channelId}, stockId=${stockId}, ${stock.stockCode}, existed=${watchlistExisted}`);
    return {
      stockId,
      stockCode: stock.stockCode,
      stockName: stock.stockName,
      watchlistExisted,
    };
  }

  /** 批量纳入关注股票 */
  async promoteBatchToWatchlist(userId: number, channelId: number, dto: PromoteBatchDto) {
    const channel = await this.getById(userId, channelId);
    if (!channel) throw new Error('渠道商不存在');

    const ids = Array.isArray(dto.ids) ? dto.ids.filter((n) => Number.isFinite(n) && n > 0) : [];
    if (!ids.length) throw new Error('未选择要纳入的股票');

    let succeeded = 0;
    let skipped = 0;
    for (const stockId of ids) {
      try {
        await this.promoteStockToWatchlist(userId, channelId, stockId);
        succeeded += 1;
      } catch {
        skipped += 1;
      }
    }

    logger.info(`渠道商批量纳入关注: channelId=${channelId}, succeeded=${succeeded}, skipped=${skipped}`);
    return { channelId, succeeded, skipped, total: ids.length };
  }
}

export const channelService = new ChannelService();
