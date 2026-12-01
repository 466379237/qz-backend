import { eq, and, or, asc, desc, count, isNull, like, inArray, sql } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { stockPool, stockRoundRecords, holdingSnapshots } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { StockPoolItem, SaveStockPoolDto, StockRoundRecord, SaveStockRoundRecordDto } from '../types/index.js';
import { dataDictService } from './dataDict.service.js';
import { sysConfigService } from './sysConfig.service.js';
import { stockSectorService } from '../modules/data-fetch/providers/stockSector.provider.js';
import { activeEtfService } from '../modules/data-analysis/providers/business/activeEtf.provider.js';
import { roundPriceByType } from '../utils/securityType.js';

/**
 * 冻结数量（网格冻结 + 股票锁定）不能超过持仓。
 *
 * 为什么要在保存时拦：做T 的「可卖底仓」= 持仓 − 冻结 − 今日已卖。
 * 冻结一旦大于持仓，可卖直接变 0，聊天/表单登记做T 全部报「可卖底仓不足」；
 * 而聊天确认卡在写节点报错前已经被消费，用户改完也提不上去
 * （000063 网格冻结 2700 / 实际持仓 2200 就是踩到这个）。
 *
 * 只拦不自动改：冻结是用户按真实挂单填的，程序不替他改数，只把矛盾点说出来。
 * 持仓还没同步（新建股池 / 快照未回填，quantity=0）时放行，避免误伤新增流程。
 */
function checkFrozenWithinHolding(params: {
  quantity: number;
  gridFrozenQty: unknown;
  stockLock: unknown;
}): { ok: boolean; message?: string } {
  const holding = Number(params.quantity) || 0;
  const frozen = (Number(params.gridFrozenQty) || 0) + (Number(params.stockLock) || 0);
  if (frozen <= 0) return { ok: true };
  if (holding <= 0) {
    return { ok: true, message: `当前持仓为 0，暂无法判断冻结 ${frozen} 股是否合理` };
  }
  if (frozen > holding) {
    return {
      ok: false,
      message: `冻结数量 ${frozen} 股超过持仓 ${holding} 股（网格冻结 + 股票锁定），请先调整冻结数量`,
    };
  }
  return { ok: true };
}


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
    /** 股票类型（精确匹配，字典 stock_type：NORMAL/MAIN） */
    stockType?: string;
    /** ETF 主动/被动（ACTIVE/PASSIVE，仅 ETF 页传） */
    etfType?: string;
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
    // 板块多选：前端以逗号分隔传入，按值拆分后 OR 模糊匹配（任一命中即返回）
    if (params.industry) {
      const sectors = String(params.industry).split(',').map((s) => s.trim()).filter(Boolean);
      if (sectors.length) {
        conditions.push(or(...sectors.map((s) => like(stockPool.industry, `%${s}%`)))!);
      }
    }
    if (params.stockSource) conditions.push(eq(stockPool.stockSource, params.stockSource));
    if (params.stockType) conditions.push(eq(stockPool.stockType, params.stockType));
    if (params.etfType) {
      // ETF 类型不落库，先实时分类再按代码集合过滤；分类结果有 10 分钟缓存，页面进入时 /stockPool/etf-types 已预热
      const classifications = await activeEtfService.classifyPoolEtfs(userId);
      const codes = classifications
        .filter((item) => item.etfType === params.etfType)
        .map((item) => item.stockCode);
      // 无匹配时直接返回空页，避免生成空 IN 条件
      if (!codes.length) return { list: [], total: 0, page, pageSize };
      conditions.push(inArray(stockPool.stockCode, codes));
    }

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
    // 新建时持仓通常还是 0（等快照回填），这里只留痕不拦截，避免误伤新增流程
    const frozenHint = checkFrozenWithinHolding({
      quantity: 0,
      gridFrozenQty: data.gridFrozenQty,
      stockLock: data.stockLock,
    });
    if (frozenHint.message) logger.warn(`股池新建冻结校验提示: ${data.stockCode} ${frozenHint.message}`);
    // 从数据字典读取回跌线默认值
    const pullbackDefaults = await dataDictService.getPullbackLineDefaults();
    // 板块未填且为股票时，自动从东财拉取个股所属板块补齐（失败不阻断创建）
    let industry = data.industry || null;
    if (!industry && (data.securityType || 'STOCK') === 'STOCK') {
      const names = await stockSectorService.fetchSectorNames(data.stockCode);
      if (names.length) industry = stockSectorService.joinSectorNames(names);
    }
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
        stockType: data.stockType || 'NORMAL',
        industry,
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
        gridFrozenQty: data.gridFrozenQty ?? null,
        gridPriceLowerLimit: data.gridPriceLowerLimit ?? null,
        gridFreezePoints: data.gridFreezePoints || null,
        tradingStrategy: data.tradingStrategy || null,
        stockLock: data.stockLock ?? null,
        amountLock: data.amountLock ? data.amountLock.toString() : null,
        stopProfitLoss: data.stopProfitLoss || null,
        // 止盈止损扩展字段
        stopLossBasePrice: data.stopLossBasePrice ?? null,
        takeProfitPrice: data.takeProfitPrice ?? null,
        isPullbackSell: data.isPullbackSell || null,
        pullbackSellPercent: data.pullbackSellPercent ?? null,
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
    const current = await this.getById(userId, id);
    if (!current) throw new Error('股池记录不存在');
    // 冻结不能超过持仓：拦在保存前，否则做T 的「可卖底仓」会被算成 0
    const frozenCheck = checkFrozenWithinHolding({
      quantity: Number((current as any).quantity) || 0,
      gridFrozenQty: data.gridFrozenQty !== undefined ? data.gridFrozenQty : (current as any).gridFrozenQty,
      stockLock: data.stockLock !== undefined ? data.stockLock : (current as any).stockLock,
    });
    if (!frozenCheck.ok) throw new Error(frozenCheck.message);
    if (frozenCheck.message) logger.warn(`股池冻结校验提示: id=${id} ${frozenCheck.message}`);
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.stockCode) updateData.stockCode = data.stockCode;
    if (data.stockName) updateData.stockName = data.stockName;
    if (data.securityType !== undefined) updateData.securityType = data.securityType;
    if (data.warningLine !== undefined) updateData.warningLine = data.warningLine.toString();
    if (data.withdrawalLine !== undefined) updateData.withdrawalLine = data.withdrawalLine.toString();
    if (data.stockStatus) updateData.stockStatus = data.stockStatus;
    // 市场状态（上升/下跌/震荡/超买/超卖）：个人复盘弹窗确认后更新，空串清空
    if (data.marketStatus !== undefined) updateData.marketStatus = data.marketStatus || null;
    // 已处理的 AI 市场状态建议（确认/跳过均记录，同一建议不重复提醒）：空串清空
    if (data.marketStatusAck !== undefined) updateData.marketStatusAck = data.marketStatusAck || null;
    if (data.stockType !== undefined) updateData.stockType = data.stockType;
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
    if (data.gridFrozenQty !== undefined) updateData.gridFrozenQty = data.gridFrozenQty;
    if (data.gridPriceLowerLimit !== undefined) updateData.gridPriceLowerLimit = data.gridPriceLowerLimit;
    if (data.gridFreezePoints !== undefined) updateData.gridFreezePoints = data.gridFreezePoints;
    if (data.tradingStrategy !== undefined) updateData.tradingStrategy = data.tradingStrategy;
    if (data.stockLock !== undefined) updateData.stockLock = data.stockLock;
    if (data.amountLock !== undefined) updateData.amountLock = data.amountLock ? data.amountLock.toString() : null;
    if (data.stopProfitLoss !== undefined) updateData.stopProfitLoss = data.stopProfitLoss;
    // 止盈止损扩展字段
    if (data.stopLossBasePrice !== undefined) updateData.stopLossBasePrice = data.stopLossBasePrice;
    if (data.takeProfitPrice !== undefined) updateData.takeProfitPrice = data.takeProfitPrice;
    if (data.isPullbackSell !== undefined) updateData.isPullbackSell = data.isPullbackSell;
    if (data.pullbackSellPercent !== undefined) updateData.pullbackSellPercent = data.pullbackSellPercent;
    if (data.stopLossPrice !== undefined) updateData.stopLossPrice = data.stopLossPrice;
    if (data.orderQuantity !== undefined) updateData.orderQuantity = data.orderQuantity;
    if (data.stopLossSource !== undefined) updateData.stopLossSource = data.stopLossSource;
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

  /**
   * 批量补齐板块：对当前用户板块为空的股票逐条从东财拉取所属板块写入
   * 串行 + 200ms 间隔，避免高频请求被东财限流
   */
  async backfillSectors(userId: number): Promise<{ checked: number; filled: number; failed: number }> {
    const db = getDb();
    const rows = await db
      .select({ id: stockPool.id, stockCode: stockPool.stockCode })
      .from(stockPool)
      .where(
        and(
          eq(stockPool.userId, userId),
          eq(stockPool.securityType, 'STOCK'),
          isNull(stockPool.deletedAt),
          or(isNull(stockPool.industry), eq(stockPool.industry, '')),
        ),
      );

    let filled = 0;
    let failed = 0;
    for (const row of rows) {
      const names = await stockSectorService.fetchSectorNames(row.stockCode);
      if (names.length) {
        await db
          .update(stockPool)
          .set({ industry: stockSectorService.joinSectorNames(names), updatedAt: new Date() })
          .where(and(eq(stockPool.id, row.id), eq(stockPool.userId, userId)));
        filled += 1;
      } else {
        failed += 1;
      }
      // 间隔 200ms 控制请求频率
      await new Promise((r) => setTimeout(r, 200));
    }
    logger.info(`[backfillSectors] userId=${userId} checked=${rows.length} filled=${filled} failed=${failed}`);
    return { checked: rows.length, filled, failed };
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
      gridFrozenQty: item.gridFrozenQty != null && item.gridFrozenQty !== ''
        ? Number(item.gridFrozenQty)
        : undefined,
      gridPriceLowerLimit: item.gridPriceLowerLimit != null && item.gridPriceLowerLimit !== ''
        ? Number(item.gridPriceLowerLimit)
        : undefined,
      // 止盈止损扩展字段（DECIMAL/INT/VARCHAR 转 number/string）
      stopLossBasePrice: item.stopLossBasePrice != null && item.stopLossBasePrice !== ''
        ? Number(item.stopLossBasePrice)
        : undefined,
      takeProfitPrice: item.takeProfitPrice != null && item.takeProfitPrice !== ''
        ? Number(item.takeProfitPrice)
        : undefined,
      pullbackSellPercent: item.pullbackSellPercent != null && item.pullbackSellPercent !== ''
        ? Number(item.pullbackSellPercent)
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

  /**
   * 评估持股状态（手动调整最高盈利时使用）
   * 复用 snapshot.calculateProfitMetrics 的评估规则：人工评估 > 盈利回撤% > 价格跌落% > 当前盈亏率 > 默认持有
   */
  private async evaluateStockStatus(
    userId: number,
    stockCode: string,
    highestProfit: number,
    currentProfit: number,
    warningLine: number | null,
    withdrawalLine: number | null,
    pnlRatio: number,
    currentDrawdown: number
  ): Promise<string> {
    const db = getDb();

    // 1. 优先检查是否有最新评估状态（人工评估优先）
    const latestSnapshot = await db
      .select({ assessedStatus: holdingSnapshots.assessedStatus })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.stockCode, stockCode),
        sql`${holdingSnapshots.assessedStatus} IS NOT NULL`
      ))
      .orderBy(desc(holdingSnapshots.snapshotDate))
      .limit(1);

    if (latestSnapshot.length > 0 && latestSnapshot[0].assessedStatus) {
      return latestSnapshot[0].assessedStatus;
    }

    // 2. 基于回撤比例评估（盈利回撤 + 价格从最高点跌落）
    // 2a. 检查盈利回撤（highestProfit > 0 时）
    if (highestProfit > 0 && withdrawalLine) {
      const drawdownRatio = ((highestProfit - currentProfit) / highestProfit) * 100;
      if (drawdownRatio >= withdrawalLine) {
        return '撤离';
      }
      if (warningLine && drawdownRatio >= warningLine) {
        return '紧急';
      }
    }

    // 2b. 检查价格从最高点跌落（currentDrawdown 是整体从最高点的跌幅）
    if (currentDrawdown > 0) {
      if (withdrawalLine && currentDrawdown >= withdrawalLine) {
        return '撤离';
      }
      if (warningLine && currentDrawdown >= warningLine) {
        return '紧急';
      }
    }

    // 3. 基于当前盈亏率评估
    if (pnlRatio > 0) {
      return '稳定';
    }

    // 4. 基于亏损程度评估（仅当 drawdown 未触发时）
    if (pnlRatio < 0) {
      if (pnlRatio <= -10) return '撤离';
      if (pnlRatio <= -5) return '紧急';
      return '持有';
    }

    // 5. 默认：持有（刚好持平）
    return '持有';
  }

  /**
   * 手动调整最高盈利，并重新计算所有衍生指标（警戒价格、撤离价格、当前跌落、模式、状态等）
   * 公式严格与 snapshot.calculateProfitMetrics 对齐，确保前后端口径一致
   *
   * 线%保护规则：若 stock_pool 现存 warningLine/withdrawalLine 与旧模式字典默认值不相等，
   * 则视为用户手动调整过，**保留用户自定义值**，不因模式切换而覆盖
   */
  async adjustHighestProfit(
    userId: number,
    stockCode: string,
    newHighestProfit: number
  ): Promise<StockPoolItem> {
    const db = getDb();

    if (Number.isNaN(Number(newHighestProfit))) {
      throw new Error('newHighestProfit 必须是有效数字');
    }
    const newHighestProfitNum = Math.round(Number(newHighestProfit) * 100) / 100;

    // 1. 查询当前股池记录
    const existing = await db
      .select()
      .from(stockPool)
      .where(and(
        eq(stockPool.stockCode, stockCode),
        eq(stockPool.userId, userId),
        isNull(stockPool.deletedAt)
      ))
      .limit(1);
    if (!existing || existing.length === 0) {
      const err: any = new Error('股池记录不存在');
      err.code = 'NOT_FOUND';
      throw err;
    }
    const row = existing[0] as any;

    const quantity = Number(row.quantity) || 0;
    const costPrice = Number(row.costPrice) || 0;
    const latestPrice = Number(row.latestPrice) || 0;
    const unrealizedPnl = Number(row.unrealizedPnl) || 0;
    const pnlRatio = Number(row.pnlRatio) || 0;
    const currentDrawdownFromRow = Number(row.currentDrawdown) || 0;
    const totalCost = Math.round(quantity * costPrice * 100) / 100;

    // 2. 读取 profit_buffer_threshold（默认 100 元），判定盈利/亏损模式
    const PROFIT_BUFFER_DEFAULT = 100;
    let profitBuffer = PROFIT_BUFFER_DEFAULT;
    try {
      const bufferCfg = await sysConfigService.getByKey('profit_buffer_threshold');
      if (bufferCfg && bufferCfg.enabled) {
        const parsed = parseFloat(bufferCfg.configValue);
        if (!Number.isNaN(parsed) && parsed >= 0) profitBuffer = parsed;
      }
    } catch (e) {
      logger.warn('[adjustHighestProfit] 读取 profit_buffer_threshold 配置失败，使用默认值 100');
    }
    const useProfitAnchor = newHighestProfitNum >= profitBuffer;
    const isProfit = newHighestProfitNum > 0 && useProfitAnchor;

    // 3. 旧模式的字典默认值（用于判断用户是否手动改过线%）
    const oldUseProfitAnchor = (Number(row.highestProfit) || 0) >= profitBuffer;
    const pullbackDefaults = await dataDictService.getPullbackLineDefaults();
    const lossDefaults = await dataDictService.getPullbackLineLossDefaults();
    const oldDefaultWarning = oldUseProfitAnchor ? Number(pullbackDefaults.warningLine) : Number(lossDefaults.warningLine);
    const oldDefaultWithdrawal = oldUseProfitAnchor ? Number(pullbackDefaults.withdrawalLine) : Number(lossDefaults.withdrawalLine);

    const curWarningLine = Number(row.warningLine);
    const curWithdrawalLine = Number(row.withdrawalLine);

    // 用户是否手动改过线%：现存值 与 旧模式字典默认值 不相等（或存在空/非法）则视作用户自定义
    // 为了避免精度差异，保留2位小数再比较
    const userChangedWarning = !Number.isNaN(curWarningLine) && Math.abs(curWarningLine - oldDefaultWarning) > 0.001;
    const userChangedWithdrawal = !Number.isNaN(curWithdrawalLine) && Math.abs(curWithdrawalLine - oldDefaultWithdrawal) > 0.001;

    // 4. 新模式的字典默认值
    const newDefaultWarning = useProfitAnchor ? Number(pullbackDefaults.warningLine) : Number(lossDefaults.warningLine);
    const newDefaultWithdrawal = useProfitAnchor ? Number(pullbackDefaults.withdrawalLine) : Number(lossDefaults.withdrawalLine);

    // 应用保护：用户自定义则保留原值，否则使用新模式默认值
    const warningLine = userChangedWarning ? curWarningLine : newDefaultWarning;
    const withdrawalLine = userChangedWithdrawal ? curWithdrawalLine : newDefaultWithdrawal;

    // 5. 重新计算 currentDrawdown（与 calculateProfitMetrics 步骤 6 对齐）
    let currentDrawdown: number;
    if (newHighestProfitNum > 0) {
      currentDrawdown = ((newHighestProfitNum - unrealizedPnl) / newHighestProfitNum) * 100;
    } else {
      // 最高盈利 <= 0 时，用 pnlRatio 直接做跌落比例
      currentDrawdown = pnlRatio;
    }
    currentDrawdown = Math.round(currentDrawdown * 100) / 100;

    // 6. 评估 stockStatus + dangerLevel（与 calculateProfitMetrics 步骤 10-11 对齐）
    //    注意：这里使用的是"当前盈亏对应的跌落"，如果 highestProfit 降低但 pnlRatio 不变，drawdown 会重新计算
    //    作为兜底，currentDrawdown 传入 new 计算值（价格跌落用 row 的历史 drawdown 难以还原，这里用新的 drawdown 近似）
    const stockStatus = await this.evaluateStockStatus(
      userId, stockCode, newHighestProfitNum, unrealizedPnl, warningLine, withdrawalLine, pnlRatio,
      // 取两者最大值：盈利回撤的 currentDrawdown（上面算的） vs 原 row 中的价格跌落（不随 highestProfit 改变）
      Math.max(currentDrawdown, currentDrawdownFromRow || 0)
    );
    let dangerLevel = 'safe';
    if (stockStatus === '撤离') dangerLevel = 'danger';
    else if (stockStatus === '紧急') dangerLevel = 'warning';

    // 7. 重新计算警戒/撤离价格（与 calculateProfitMetrics 步骤 12 对齐）
    let warningPnl: number, withdrawalPnl: number;
    if (useProfitAnchor) {
      warningPnl = newHighestProfitNum * (100 - warningLine) / 100;
      withdrawalPnl = newHighestProfitNum * (100 - withdrawalLine) / 100;
    } else {
      warningPnl = -totalCost * warningLine / 100;
      withdrawalPnl = -totalCost * withdrawalLine / 100;
    }
    let warningPrice: number, withdrawalPrice: number;
    if (quantity > 0) {
      // 按证券类型舍入（股票 2 位 / ETF·转债 3 位），与 profile 中价格列口径一致
      warningPrice = Number(roundPriceByType(costPrice + warningPnl / quantity, stockCode));
      withdrawalPrice = Number(roundPriceByType(costPrice + withdrawalPnl / quantity, stockCode));
    } else {
      warningPrice = 0;
      withdrawalPrice = 0;
    }

    // 8. 原子更新 stock_pool 所有衍生字段（不修改 highestPrice，它是股价维度，独立于盈亏维度的 highestProfit）
    await db
      .update(stockPool)
      .set({
        highestProfit: newHighestProfitNum.toFixed(2),
        currentDrawdown: currentDrawdown.toFixed(2),
        warningLine: warningLine.toFixed(2),
        withdrawalLine: withdrawalLine.toFixed(2),
        warningPrice: roundPriceByType(warningPrice, stockCode),
        withdrawalPrice: roundPriceByType(withdrawalPrice, stockCode),
        isProfit,
        stockStatus,
        dangerLevel,
        updatedAt: new Date(),
      })
      .where(eq(stockPool.id, row.id));

    // 9. 返回格式化后的完整记录（先重新查询，避免类型/字段不一致）
    const fresh = await this.getById(userId, row.id);
    if (!fresh) {
      const err: any = new Error('股池记录不存在');
      err.code = 'NOT_FOUND';
      throw err;
    }
    return fresh;
  }
}

export const stockPoolService = new StockPoolService();
