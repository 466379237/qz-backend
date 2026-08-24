import { eq, and, asc, desc, count, isNull, like, sql } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { stockPool, stockRoundRecords } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { StockPoolItem, SaveStockPoolDto, StockRoundRecord, SaveStockRoundRecordDto } from '../types/index.js';
import { dataDictService } from './dataDict.service.js';

/**
 * 股池服务 — CRUD + 批量查询
 */
export class StockPoolService {

  /** 前端排序字段 → DB 列映射 */
  private readonly sortFieldMap: Record<string, any> = {
    stockCode: stockPool.stockCode,
    stockName: stockPool.stockName,
    securityType: stockPool.securityType,
    quantity: stockPool.quantity,
    costPrice: stockPool.costPrice,
    latestPrice: stockPool.latestPrice,
    marketValue: stockPool.marketValue,
    unrealizedPnl: stockPool.unrealizedPnl,
    pnlRatio: stockPool.pnlRatio,
    highestProfit: stockPool.highestProfit,
    currentDrawdown: stockPool.currentDrawdown,
    highestPrice: stockPool.highestPrice,
    warningLine: stockPool.warningLine,
    withdrawalLine: stockPool.withdrawalLine,
    stockStatus: stockPool.stockStatus,
    dangerLevel: stockPool.dangerLevel,
    industry: stockPool.industry,
    stockSource: stockPool.stockSource,
    gridTrading: stockPool.gridTrading,
    tradingStrategy: stockPool.tradingStrategy,
    stockLock: stockPool.stockLock,
    amountLock: stockPool.amountLock,
    trendType: stockPool.trendType,
    trendDays: stockPool.trendDays,
  };

  /**
   * 分页查询股池列表
   * 支持 stockCode/stockName/industry 模糊搜索、动态排序
   */
  async getList(userId: number, params: {
    page?: number;
    pageSize?: number;
    stockCode?: string;
    stockName?: string;
    /** 证券类型（精确匹配） */
    securityType?: string;
    industry?: string;
    /** 股票来源（精确匹配） */
    stockSource?: string;
    sortField?: string;
    sortOrder?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 10;
    const offset = (page - 1) * pageSize;

    const conditions: any[] = [eq(stockPool.userId, userId), isNull(stockPool.deletedAt)];
    if (params.stockCode) conditions.push(like(stockPool.stockCode, `%${params.stockCode}%`));
    if (params.stockName) conditions.push(like(stockPool.stockName, `%${params.stockName}%`));
    if (params.securityType) conditions.push(eq(stockPool.securityType, params.securityType));
    if (params.industry) conditions.push(like(stockPool.industry, `%${params.industry}%`));
    if (params.stockSource) conditions.push(eq(stockPool.stockSource, params.stockSource));

    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(stockPool).where(where);
    const total = totalResult[0]?.total || 0;

    // 动态排序：根据 sortField 映射到 DB 列，sortOrder 决定升降序
    const mappedField = this.sortFieldMap[params.sortField || ''] || null;
    const orderDir = params.sortOrder === 'asc' ? asc : desc;
    const orderBy = mappedField ? orderDir(mappedField) : desc(stockPool.updatedAt);

    const list = await db
      .select()
      .from(stockPool)
      .where(where)
      .orderBy(orderBy)
      .limit(pageSize)
      .offset(offset);

    return { list: list.map(this.formatItem), total, page, pageSize };
  }

  /**
   * 按ID查询
   */
  async getById(userId: number, id: number): Promise<StockPoolItem | null> {
    const db = getDb();
    const [record] = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.id, id), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);
    return record ? this.formatItem(record) : null;
  }

  /**
   * 按股票代码查询
   */
  async getByStockCode(userId: number, stockCode: string): Promise<StockPoolItem | null> {
    const db = getDb();
    const [record] = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);
    return record ? this.formatItem(record) : null;
  }

  /**
   * 批量查询（供 enrichHoldings 使用）
   */
  async getByStockCodes(userId: number, stockCodes: string[]): Promise<StockPoolItem[]> {
    if (!stockCodes.length) return [];
    const db = getDb();
    const records = await db
      .select()
      .from(stockPool)
      .where(
        and(
          eq(stockPool.userId, userId),
          sql`${stockPool.stockCode} IN (${sql.join(stockCodes.map(c => sql`${c}`), sql`,`)})`,
          isNull(stockPool.deletedAt)
        )
      );
    return records.map(this.formatItem);
  }

  /**
   * 创建股池记录
   */
  async create(userId: number, data: SaveStockPoolDto): Promise<StockPoolItem> {
    const db = getDb();
    // 从数据字典读取回跌线默认值
    const pullbackDefaults = await dataDictService.getPullbackLineDefaults();
    const result = await db
      .insert(stockPool)
      .values({
        uuid: generateUuid(),
        userId,
        stockCode: data.stockCode,
        stockName: data.stockName,
        securityType: data.securityType || 'STOCK',
        warningLine: data.warningLine?.toString() || pullbackDefaults.warningLine,
        withdrawalLine: data.withdrawalLine?.toString() || pullbackDefaults.withdrawalLine,
        stockStatus: data.stockStatus || '持有',
        industry: data.industry || null,
        note: data.note || null,
        stockSource: data.stockSource || null,
        channelBuyRange: data.channelBuyRange || null,
        channelStopLossRange: data.channelStopLossRange || null,
        channelPosition: data.channelPosition || null,
        gridTrading: data.gridTrading || null,
        // 网格交易扩展字段
        gridBasePrice: data.gridBasePrice ?? null,
        gridSellQty: data.gridSellQty ?? null,
        gridBuyQty: data.gridBuyQty ?? null,
        gridFreezePoints: data.gridFreezePoints || null,
        tradingStrategy: data.tradingStrategy || null,
        stockLock: data.stockLock ?? null,
        amountLock: data.amountLock ? data.amountLock.toString() : null,
        stopProfitLoss: data.stopProfitLoss || null,
        // 止盈止损扩展字段
        stopLossBasePrice: data.stopLossBasePrice ?? null,
        takeProfitPrice: data.takeProfitPrice ?? null,
        isPullbackSell: data.isPullbackSell || null,
        stopLossPrice: data.stopLossPrice ?? null,
        orderQuantity: data.orderQuantity ?? null,
        pullbackSellPeak: data.pullbackSellPeak ?? null,
        pullbackSellCumulative: data.pullbackSellCumulative ?? null,
        bounceBuyLow: data.bounceBuyLow ?? null,
        bounceBuyCumulative: data.bounceBuyCumulative ?? null,
      } as any)
      .$returningId();

    const id = result[0]?.id;
    logger.info(`股池创建: id=${id}, ${data.stockCode} ${data.stockName}`);
    return this.getById(userId, id!) as Promise<StockPoolItem>;
  }

  /**
   * 更新股池记录（仅更新可编辑的元数据字段）
   */
  async update(userId: number, id: number, data: SaveStockPoolDto): Promise<StockPoolItem> {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.stockCode) updateData.stockCode = data.stockCode;
    if (data.stockName) updateData.stockName = data.stockName;
    if (data.securityType !== undefined) updateData.securityType = data.securityType;
    if (data.warningLine !== undefined) updateData.warningLine = data.warningLine.toString();
    if (data.withdrawalLine !== undefined) updateData.withdrawalLine = data.withdrawalLine.toString();
    if (data.stockStatus) updateData.stockStatus = data.stockStatus;
    if (data.dkStatus !== undefined) updateData.dkStatus = data.dkStatus || null;
    if (data.bollStatus !== undefined) updateData.bollStatus = data.bollStatus || null;
    if (data.skdjStatus !== undefined) updateData.skdjStatus = data.skdjStatus || null;
    if (data.macdStatus !== undefined) updateData.macdStatus = data.macdStatus || null;
    if (data.volumeStatus !== undefined) updateData.volumeStatus = data.volumeStatus || null;
    if (data.industry !== undefined) updateData.industry = data.industry;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.stockSource !== undefined) updateData.stockSource = data.stockSource;
    if (data.channelBuyRange !== undefined) updateData.channelBuyRange = data.channelBuyRange;
    if (data.channelStopLossRange !== undefined) updateData.channelStopLossRange = data.channelStopLossRange;
    if (data.channelPosition !== undefined) updateData.channelPosition = data.channelPosition;
    if (data.gridTrading !== undefined) updateData.gridTrading = data.gridTrading;
    // 网格交易扩展字段
    if (data.gridBasePrice !== undefined) updateData.gridBasePrice = data.gridBasePrice;
    if (data.gridSellQty !== undefined) updateData.gridSellQty = data.gridSellQty;
    if (data.gridBuyQty !== undefined) updateData.gridBuyQty = data.gridBuyQty;
    if (data.gridFreezePoints !== undefined) updateData.gridFreezePoints = data.gridFreezePoints;
    if (data.tradingStrategy !== undefined) updateData.tradingStrategy = data.tradingStrategy;
    if (data.stockLock !== undefined) updateData.stockLock = data.stockLock;
    if (data.amountLock !== undefined) updateData.amountLock = data.amountLock ? data.amountLock.toString() : null;
    if (data.stopProfitLoss !== undefined) updateData.stopProfitLoss = data.stopProfitLoss;
    // 止盈止损扩展字段
    if (data.stopLossBasePrice !== undefined) updateData.stopLossBasePrice = data.stopLossBasePrice;
    if (data.takeProfitPrice !== undefined) updateData.takeProfitPrice = data.takeProfitPrice;
    if (data.isPullbackSell !== undefined) updateData.isPullbackSell = data.isPullbackSell;
    if (data.stopLossPrice !== undefined) updateData.stopLossPrice = data.stopLossPrice;
    if (data.orderQuantity !== undefined) updateData.orderQuantity = data.orderQuantity;
    if (data.pullbackSellPeak !== undefined) updateData.pullbackSellPeak = data.pullbackSellPeak;
    if (data.pullbackSellCumulative !== undefined) updateData.pullbackSellCumulative = data.pullbackSellCumulative;
    if (data.bounceBuyLow !== undefined) updateData.bounceBuyLow = data.bounceBuyLow;
    if (data.bounceBuyCumulative !== undefined) updateData.bounceBuyCumulative = data.bounceBuyCumulative;
    if (data.remark !== undefined) updateData.remark = data.remark;

    await db
      .update(stockPool)
      .set(updateData)
      .where(and(eq(stockPool.id, id), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));

    logger.info(`股池更新: id=${id}`);
    return this.getById(userId, id) as Promise<StockPoolItem>;
  }

  /**
   * 软删除股池记录
   */
  async delete(userId: number, id: number): Promise<{ id: number; deletedAt: string }> {
    const db = getDb();
    const deletedAt = new Date();
    await db
      .update(stockPool)
      .set({ deletedAt, deletedBy: 'system', updatedAt: deletedAt })
      .where(and(eq(stockPool.id, id), eq(stockPool.userId, userId)));
    logger.info(`股池删除: id=${id}`);
    return { id, deletedAt: deletedAt.toISOString() };
  }

  /** 格式化 Decimal/Numeric 字段为 number */
  private formatItem(item: any): StockPoolItem {
    return {
      ...item,
      costPrice: item.costPrice ? Number(item.costPrice) : undefined,
      latestPrice: item.latestPrice ? Number(item.latestPrice) : undefined,
      marketValue: item.marketValue ? Number(item.marketValue) : undefined,
      unrealizedPnl: item.unrealizedPnl ? Number(item.unrealizedPnl) : undefined,
      pnlRatio: item.pnlRatio ? Number(item.pnlRatio) : undefined,
      highestProfit: item.highestProfit ? Number(item.highestProfit) : undefined,
      // 历史最大亏损为负数，不能按 truthy 判断，需显式判空
      lowestProfit: item.lowestProfit != null ? Number(item.lowestProfit) : undefined,
      currentDrawdown: item.currentDrawdown ? Number(item.currentDrawdown) : undefined,
      highestPrice: item.highestPrice ? Number(item.highestPrice) : undefined,
      warningLine: item.warningLine ? Number(item.warningLine) : undefined,
      withdrawalLine: item.withdrawalLine ? Number(item.withdrawalLine) : undefined,
      warningPrice: item.warningPrice ? Number(item.warningPrice) : undefined,
      withdrawalPrice: item.withdrawalPrice ? Number(item.withdrawalPrice) : undefined,
      // 本轮累计资金持有成本（上传时按日费率累加）
      roundHoldingCost: Number(item.roundHoldingCost) || 0,
      // drizzle 返回 camelCase；勿用 amount_lock 覆盖导致锁定丢失
      amountLock: item.amountLock != null && item.amountLock !== ''
        ? Number(item.amountLock)
        : undefined,
      // 网格交易扩展字段（DECIMAL/INT 转 number，空串/空值置 undefined）
      gridBasePrice: item.gridBasePrice != null && item.gridBasePrice !== ''
        ? Number(item.gridBasePrice)
        : undefined,
      gridSellQty: item.gridSellQty != null && item.gridSellQty !== ''
        ? Number(item.gridSellQty)
        : undefined,
      gridBuyQty: item.gridBuyQty != null && item.gridBuyQty !== ''
        ? Number(item.gridBuyQty)
        : undefined,
      // 止盈止损扩展字段（DECIMAL/INT/VARCHAR 转 number/string）
      stopLossBasePrice: item.stopLossBasePrice != null && item.stopLossBasePrice !== ''
        ? Number(item.stopLossBasePrice)
        : undefined,
      takeProfitPrice: item.takeProfitPrice != null && item.takeProfitPrice !== ''
        ? Number(item.takeProfitPrice)
        : undefined,
      stopLossPrice: item.stopLossPrice != null && item.stopLossPrice !== ''
        ? Number(item.stopLossPrice)
        : undefined,
      orderQuantity: item.orderQuantity != null && item.orderQuantity !== ''
        ? Number(item.orderQuantity)
        : undefined,
      // 条件交易字段（DECIMAL 转 number，空串/空值置 undefined）
      pullbackSellPeak: item.pullbackSellPeak != null && item.pullbackSellPeak !== ''
        ? Number(item.pullbackSellPeak)
        : undefined,
      pullbackSellCumulative: item.pullbackSellCumulative != null && item.pullbackSellCumulative !== ''
        ? Number(item.pullbackSellCumulative)
        : undefined,
      bounceBuyLow: item.bounceBuyLow != null && item.bounceBuyLow !== ''
        ? Number(item.bounceBuyLow)
        : undefined,
      bounceBuyCumulative: item.bounceBuyCumulative != null && item.bounceBuyCumulative !== ''
        ? Number(item.bounceBuyCumulative)
        : undefined,
      isProfit: Boolean(item.isProfit),
    };
  }

  // ========== 轮次记录管理 ==========

  /**
   * 获取当前轮次（最新版本）的所有记录
   * 先查 stock_pool.version，再查 round_number = version 的记录
   */
  async getLatestRoundRecords(userId: number, stockCode: string): Promise<StockRoundRecord[]> {
    const db = getDb();
    const [poolRecord] = await db
      .select({ version: stockPool.version })
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);
    if (!poolRecord) return [];
    const records = await db
      .select()
      .from(stockRoundRecords)
      .where(
        and(
          eq(stockRoundRecords.userId, userId),
          eq(stockRoundRecords.stockCode, stockCode),
          eq(stockRoundRecords.roundNumber, poolRecord.version ?? 0),
          isNull(stockRoundRecords.deletedAt)
        )
      )
      .orderBy(stockRoundRecords.createdAt);
    return records.map(this.formatRoundRecord);
  }

  /**
   * 获取某股票所有轮次记录
   */
  async getRoundRecords(userId: number, stockCode: string): Promise<StockRoundRecord[]> {
    const db = getDb();
    const records = await db
      .select()
      .from(stockRoundRecords)
      .where(
        and(
          eq(stockRoundRecords.userId, userId),
          eq(stockRoundRecords.stockCode, stockCode),
          isNull(stockRoundRecords.deletedAt)
        )
      )
      .orderBy(desc(stockRoundRecords.roundNumber), stockRoundRecords.createdAt);
    return records.map(this.formatRoundRecord);
  }

  /**
   * 新增轮次记录
   */
  async addRoundRecord(userId: number, stockCode: string, stockName: string, data: SaveStockRoundRecordDto): Promise<StockRoundRecord> {
    const db = getDb();
    const result = await db
      .insert(stockRoundRecords)
      .values({
        uuid: generateUuid(),
        userId,
        stockCode,
        stockName,
        roundNumber: data.roundNumber,
        reason: data.reason ?? null,
        note: data.note ?? null,
      })
      .$returningId();
    const id = result[0]?.id;
    const [record] = await db
      .select()
      .from(stockRoundRecords)
      .where(and(eq(stockRoundRecords.id, id), eq(stockRoundRecords.userId, userId)))
      .limit(1);
    return this.formatRoundRecord(record);
  }

  /**
   * 更新轮次记录
   */
  async updateRoundRecord(userId: number, id: number, data: SaveStockRoundRecordDto): Promise<StockRoundRecord> {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };
    if (data.roundNumber !== undefined) updateData.roundNumber = data.roundNumber;
    if (data.reason !== undefined) updateData.reason = data.reason;
    if (data.note !== undefined) updateData.note = data.note;
    await db
      .update(stockRoundRecords)
      .set(updateData)
      .where(and(eq(stockRoundRecords.id, id), eq(stockRoundRecords.userId, userId)));
    const [record] = await db
      .select()
      .from(stockRoundRecords)
      .where(and(eq(stockRoundRecords.id, id), eq(stockRoundRecords.userId, userId)))
      .limit(1);
    return this.formatRoundRecord(record);
  }

  /**
   * 软删除轮次记录
   */
  async deleteRoundRecord(userId: number, id: number): Promise<void> {
    const db = getDb();
    await db
      .update(stockRoundRecords)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(stockRoundRecords.id, id), eq(stockRoundRecords.userId, userId)));
    logger.info(`轮次记录删除: id=${id}`);
  }

  /**
   * 热点风向落库：按代码幂等写入股池；已存在则仅补名称/来源，不覆盖用户风控字段
   */
  async ensureFromHotspot(
    userId: number,
    data: {
      stockCode: string;
      stockName: string;
      securityType: 'STOCK' | 'ETF' | 'CB';
      note?: string | null;
    },
  ): Promise<{ created: boolean; id: number }> {
    const stockCode = String(data.stockCode || '').trim();
    const stockName = String(data.stockName || '').trim();
    if (!stockCode || !stockName) {
      throw new Error('股票代码和名称不能为空');
    }

    const existing = await this.getByStockCode(userId, stockCode);
    if (existing) {
      const patch: SaveStockPoolDto = {
        stockCode,
        stockName,
      };
      // 仅当来源为空时写热点来源，避免覆盖用户手工来源
      if (!existing.stockSource) {
        patch.stockSource = '热点风向';
      }
      if (data.note && !existing.note) {
        patch.note = data.note;
      }
      // securityType 若原为空/默认且目标为 ETF，可纠正
      if (data.securityType === 'ETF' && existing.securityType !== 'ETF') {
        patch.securityType = 'ETF';
      }
      await this.update(userId, existing.id, patch);
      return { created: false, id: existing.id };
    }

    const created = await this.create(userId, {
      stockCode,
      stockName,
      securityType: data.securityType,
      stockSource: '热点风向',
      note: data.note || '热点风向自动入库',
    });
    return { created: true, id: created.id };
  }

  /** 格式化轮次记录 */
  private formatRoundRecord(item: any): StockRoundRecord {
    return {
      uuid: item.uuid,
      id: item.id,
      stockCode: item.stockCode,
      stockName: item.stockName,
      roundNumber: item.roundNumber,
      reason: item.reason ?? null,
      note: item.note ?? null,
      createdAt: item.createdAt?.toISOString ? item.createdAt.toISOString() : item.createdAt,
      updatedAt: item.updatedAt?.toISOString ? item.updatedAt.toISOString() : item.updatedAt,
    };
  }
}

export const stockPoolService = new StockPoolService();
