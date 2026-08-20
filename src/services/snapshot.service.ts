import { eq, and, desc, sql, gte, lte, gt, inArray, isNull, ne, asc } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb, mysql } from '../config/database.js';
import { holdingSnapshots, trades, stockPool, stockPrices, reviewRecords, dataDicts, sysConfigs, clearedHoldingsHistory } from '../db/schema.js';
import { parseMdTable } from '../utils/mdParser.js';
import { logger } from '../utils/logger.js';
import type { HoldingSnapshot, UploadSnapshotResult, SnapshotBatchItem, SnapshotDateCheckResult } from '../types/index.js';
import { dataDictService } from './dataDict.service.js';
import { sysConfigService } from './sysConfig.service.js';
import { stockKlineService } from './stockKline.service.js';
import { classifySecurityType } from '../utils/securityType.js';

/** 使用本地时区格式化日期为 YYYY-MM-DD */
function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 使用本地时区格式化日期时间为 YYYY-MM-DD HH:mm:ss */
function formatLocalDateTime(d: Date): string {
  const y = d.getFullYear();
  const M = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  return `${y}-${M}-${day} ${h}:${m}:${s}`;
}

/** 生成批次 ID：yyyyMMddHHmmss */
function generateBatchId(): string {
  const now = new Date();
  const y = now.getFullYear();
  const M = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  return `${y}${M}${d}${h}${m}${s}`;
}

/**
 * 持仓快照服务
 * 处理 data.md 文本上传解析、快照查询、历史趋势
 */
export class SnapshotService {

  /**
   * 上传并解析快照数据
   * 1. 解析 Markdown 表格文本
   * 2. 对比已持有股票，处理未上传的股票
   * 3. 计算完整利润指标（最高盈利、回撤、持股状态）
   * 4. 应用试探状态逻辑（新股票/清仓重买=试探，连续3次上传后解除）
   * 5. 写入 holding_snapshots 表（包含完整指标）
   * 6. 写入/更新 stock_pool 表（复用计算指标）
   * @param content data.md 文本内容
   * @param overwrite 三态：true=先清理同日旧批次再上传；false=同日已存在时抛业务错误（前端预检后的兜底）；undefined（不传）=不校验直接上传（保持历史行为）
   * @returns 上传结果
   */
  async uploadSnapshot(userId: number, content: string, snapshotDateStr?: string, title?: string, overwrite?: boolean): Promise<UploadSnapshotResult> {
    const db = getDb();
    const rows = parseMdTable(content);

    if (!rows.length) {
      throw new Error('未能解析到有效持仓数据，请检查格式');
    }

    // 每次上传生成独立批次 ID 和完整时间戳，确保不覆盖
    const batchId = generateBatchId();
    const snapshotDate = snapshotDateStr
      ? new Date(`${snapshotDateStr}T15:00:00`)
      : new Date();
    let insertedCount = 0;

    // 快照业务日（YYYY-MM-DD），用于取官方收盘价
    const tradeDateStr = formatLocalDate(snapshotDate);

    // ★ 0. 预取全部官方收盘价（腾讯日K），任一只缺失即整体中止，避免半写状态
    const closeQuoteMap = new Map<string, NonNullable<Awaited<ReturnType<typeof stockKlineService.getClosePrice>>>>();
    for (const row of rows) {
      const closeQuote = await stockKlineService.getClosePrice(row.stockCode, tradeDateStr);
      if (!closeQuote) {
        throw new Error(
          `无法获取 ${row.stockCode}（${row.stockName}）在 ${tradeDateStr} 的官方收盘价，已中止上传。请稍后重试，勿使用文本现价凑数。`
        );
      }
      closeQuoteMap.set(row.stockCode, closeQuote);
    }

    // ★ 0.5 同日唯一快照校验：一个日期只能有一个快照
    // 价格预取成功后才执行（避免价格获取失败时旧数据已被清理）
    // - overwrite=true → 先清理同日旧批次再上传
    // - overwrite=false → 同日已有旧批次时抛业务错误（code 4092），由前端提示是否覆盖
    const existingDateBatches = await this.findBatchesByDate(userId, tradeDateStr);
    if (existingDateBatches.length > 0) {
      logger.info(
        `[uploadSnapshot] userId=${userId}, date=${tradeDateStr} 检测到 ${existingDateBatches.length} 个同日旧批次: ` +
        existingDateBatches.map(b => `${b.batchId}(条数=${b.stockCount}, 标题=${b.title || '无'})`).join(' | ') +
        `, overwrite=${overwrite}`
      );
      if (overwrite === true) {
        // 覆盖：先清理同日旧批次再上传
        logger.info(`[uploadSnapshot] userId=${userId}, date=${tradeDateStr} overwrite=true → 开始清理同日旧批次`);
        const clearedCount = await this.deleteBatchesByDate(userId, tradeDateStr);
        logger.info(`[uploadSnapshot] userId=${userId}, date=${tradeDateStr} 同日旧批次清理完成，共清理 ${clearedCount} 条记录，开始写入新批次 batchId=${batchId}`);
      } else if (overwrite === false) {
        // 校验兜底：前端已预检过仍冲突（如并发）→ 抛业务错误
        logger.info(`[uploadSnapshot] userId=${userId}, date=${tradeDateStr} overwrite=false → 抛出 code=4092，中止上传`);
        throw this.buildSnapshotDateExistsError(tradeDateStr, existingDateBatches);
      } else {
        // undefined（不传）：不校验直接上传，保持历史行为（该入口未接入同日唯一约束）
        logger.info(`[uploadSnapshot] userId=${userId}, date=${tradeDateStr} overwrite=undefined（未传）→ 不校验同日批次，直接上传（batchId=${batchId}）`);
      }
    } else {
      logger.info(`[uploadSnapshot] userId=${userId}, date=${tradeDateStr} 无同日旧批次，直接上传（batchId=${batchId}）`);
    }

    // ★ 1. 对比已持有股票，处理未上传的股票（价格校验通过后才写库）
    const uploadedStockCodes = rows.map(r => r.stockCode);
    await this.handleUnuploadedStocks(userId, uploadedStockCodes, batchId, snapshotDate);

    // 读取日资金持有成本费率（万分之）
    const holdingCostRate = await this.resolveHoldingCostRate();

    for (const row of rows) {
      // ★ 现价权威源：腾讯日K收盘价（预取缓存）；禁止采信上传文本中的现价列
      const closeQuote = closeQuoteMap.get(row.stockCode)!;
      if (Number(row.latestPrice) > 0 && Math.abs(Number(row.latestPrice) - closeQuote.close) > 0.001) {
        logger.info(
          `忽略上传文本现价: ${row.stockCode} 文本=${row.latestPrice}, 接口收盘=${closeQuote.close}(${closeQuote.tradeDate})`
        );
      }
      const latestPrice = closeQuote.close;

      // 2. 计算衍生指标（券商成本仅用上传文件成本价，防利滚利；市值/盈亏按接口收盘价）
      const marketValue = Math.round(row.quantity * latestPrice * 100) / 100;
      const brokerTotalCost = Math.round(row.quantity * row.costPrice * 100) / 100;
      const dailyHoldingCost = Math.round(brokerTotalCost * holdingCostRate / 10000 * 100) / 100;
      const roundHoldingCost = await this.calcRoundHoldingCost(
        userId, row.stockCode, snapshotDate, dailyHoldingCost
      );
      // 并入股票成本
      const stockTotalCost = Math.round((brokerTotalCost + roundHoldingCost) * 100) / 100;
      const effectiveCostPrice = row.quantity > 0
        ? Math.round(stockTotalCost / row.quantity * 1000) / 1000
        : 0;
      const unrealizedPnl = Math.round((marketValue - stockTotalCost) * 100) / 100;
      const pnlRatio = stockTotalCost > 0
        ? Math.round(((marketValue - stockTotalCost) / stockTotalCost) * 10000) / 100
        : 0;

      // ★ 3. 先计算完整指标（最高盈利、回撤、持股状态）— 使用摊入后成本价
      const profitMetrics = await this.calculateProfitMetrics(
        userId, row.stockCode, row.stockName,
        row.quantity, effectiveCostPrice, latestPrice,
        marketValue, unrealizedPnl, pnlRatio
      );

      // ★ 4. 试探状态逻辑：新股票/重新买入设为试探，连续3次上传后解除
      const { stockStatus: finalStatus, dangerLevel: finalDangerLevel } = await this.applyProbeLogic(
        userId, row.stockCode, profitMetrics.stockStatus, profitMetrics.dangerLevel
      );
      profitMetrics.stockStatus = finalStatus;
      profitMetrics.dangerLevel = finalDangerLevel;

      // ★ 趋势分析：基于历史价格序列判断连涨/连跌/横盘
      const trendResult = await this.analyzePriceTrend(userId, row.stockCode, latestPrice);

      // ★ 5. 将完整结果保存到 holding_snapshots
      await db
        .insert(holdingSnapshots)
        .values({
          uuid: generateUuid(),
          userId,
          batchId,
          snapshotDate,
          stockCode: row.stockCode,
          stockName: row.stockName,
          quantity: row.quantity,
          latestPrice: latestPrice.toString(),
          costPrice: effectiveCostPrice.toString(),
          marketValue: marketValue.toString(),
          totalCost: stockTotalCost.toString(),
          dailyHoldingCost: dailyHoldingCost.toString(),
          roundHoldingCost: roundHoldingCost.toString(),
          unrealizedPnl: unrealizedPnl.toString(),
          pnlRatio: pnlRatio.toString(),
          // ★ 新增完整指标
          highestProfit: profitMetrics.highestProfit.toString(),
          currentDrawdown: profitMetrics.currentDrawdown.toString(),
          highestPrice: profitMetrics.highestPrice.toString(),
          warningLine: profitMetrics.warningLine ? profitMetrics.warningLine.toString() : null,
          withdrawalLine: profitMetrics.withdrawalLine ? profitMetrics.withdrawalLine.toString() : null,
          warningPrice: profitMetrics.warningPrice?.toString() ?? null,
          withdrawalPrice: profitMetrics.withdrawalPrice?.toString() ?? null,
          stockStatus: profitMetrics.stockStatus,
          dangerLevel: profitMetrics.dangerLevel,
          // DK状态：从 stock_pool 读取用户配置的值，作为每日历史记录
          dkStatus: profitMetrics.dkStatus,
          // BOLL指标：从 stock_pool 读取用户配置的值，作为每日历史记录
          bollStatus: profitMetrics.bollStatus,
          // SKDJ指标：从 stock_pool 读取用户配置的值，作为每日历史记录
          skdjStatus: profitMetrics.skdjStatus,
          // MACD指标：从 stock_pool 读取用户配置的值，作为每日历史记录
          macdStatus: profitMetrics.macdStatus,
          trendType: trendResult.trendType,
          trendDays: trendResult.trendDays,
          title: title || '',
        });

      // ★ 6. upsert 股池（复用相同的计算结果）
      await this.upsertStockPoolWithMetrics(
        userId, row.stockCode, row.stockName,
        row.quantity, effectiveCostPrice, latestPrice,
        marketValue, unrealizedPnl, pnlRatio,
        profitMetrics,
        trendResult,
        roundHoldingCost
      );

      // ★ 6. 锁定检查：判断股票/金额锁定是否满足
      await this.checkLockConstraints(userId, row.stockCode);

      insertedCount++;
    }

    logger.info(`快照上传成功: batchId=${batchId}, 共 ${insertedCount} 条记录`);
    return {
      message: `快照上传成功，共导入 ${insertedCount} 条记录`,
      snapshotDate: formatLocalDate(snapshotDate),
      batchId,
      count: insertedCount,
      title: title || '',
    };
  }

  /**
   * 获取所有上传批次列表（按时间倒序）
   * @param startDate 筛选起始日期 YYYY-MM-DD（可选）
   * @param endDate 筛选结束日期 YYYY-MM-DD（可选）
   */
  async listBatches(userId: number, startDate?: string, endDate?: string): Promise<SnapshotBatchItem[]> {
    const db = getDb();

    // 构建查询条件（排除空 batchId 的旧数据）
    const conditions: any[] = [
      eq(holdingSnapshots.userId, userId),
      ne(holdingSnapshots.batchId, ''),
      /** 只统计 quantity > 0 的真实持仓，排除 handleUnuploadedStocks 插入的零值记录 */
      gt(holdingSnapshots.quantity, 0),
    ];
    if (startDate) {
      conditions.push(gte(holdingSnapshots.snapshotDate, new Date(`${startDate}T00:00:00`)));
    }
    if (endDate) {
      conditions.push(lte(holdingSnapshots.snapshotDate, new Date(`${endDate}T23:59:59`)));
    }

    const query = db
      .select({
        batchId: holdingSnapshots.batchId,
        snapshotDate: holdingSnapshots.snapshotDate,
        stockCount: sql<number>`COUNT(*)`,
        title: sql<string>`MAX(${holdingSnapshots.title})`,
        reviewId: reviewRecords.id,
        reviewStatus: reviewRecords.status,
      })
      .from(holdingSnapshots)
      .leftJoin(reviewRecords, and(
        eq(holdingSnapshots.batchId, reviewRecords.batchId),
        eq(reviewRecords.userId, userId),
        isNull(reviewRecords.deletedAt),
      ))
      .where(and(...conditions))
      .groupBy(holdingSnapshots.batchId, holdingSnapshots.snapshotDate, reviewRecords.id, reviewRecords.status)
      .orderBy(desc(holdingSnapshots.snapshotDate));

    // 执行查询（条件已嵌入 query 中）
    const results = await query;

    return results.map(r => ({
      batchId: r.batchId,
      snapshotDate: r.snapshotDate instanceof Date
        ? formatLocalDate(r.snapshotDate)
        : String(r.snapshotDate),
      stockCount: r.stockCount,
      title: r.title || '',
      reviewId: r.reviewId ?? null,
      reviewStatus: r.reviewStatus ?? null,
    }));
  }

  /**
   * 获取某批次详情
   * @param batchId 批次 ID
   */
  async getBatchDetail(userId: number, batchId: string): Promise<HoldingSnapshot[]> {
    const db = getDb();

    const records = await db
      .select()
      .from(holdingSnapshots)
      .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.batchId, batchId)))
      .orderBy(holdingSnapshots.stockCode);

    return records.map(r => ({
      ...r,
      snapshotDate: r.snapshotDate instanceof Date
        ? r.snapshotDate.toISOString()
        : String(r.snapshotDate),
      latestPrice: Number(r.latestPrice),
      costPrice: Number(r.costPrice),
      marketValue: Number(r.marketValue),
      totalCost: Number(r.totalCost),
      dailyHoldingCost: Number((r as any).dailyHoldingCost ?? 0),
      roundHoldingCost: Number((r as any).roundHoldingCost ?? 0),
      unrealizedPnl: Number(r.unrealizedPnl),
      pnlRatio: Number(r.pnlRatio),
    }));
  }

  /**
   * 删除某批次所有记录，并清理关联交易记录（对外入口）
   * @param batchId 批次 ID
   * @returns 删除的记录数
   */
  async deleteBatch(userId: number, batchId: string): Promise<number> {
    return this.deleteBatchInternal(userId, batchId);
  }

  /**
   * 删除批次内部实现（deleteBatch 与「覆盖上传」共用）
   * 1. 删除 holding_snapshots 中该 batchId 的所有快照
   * 2. 对该批次涉及的股票，检查是否还有其他批次快照
   * 3. 如无任何快照剩余，软删除 trades 表中该股票的交易记录
   * @param batchId 批次 ID
   * @returns 删除的记录数
   */
  private async deleteBatchInternal(userId: number, batchId: string): Promise<number> {
    const db = getDb();

    // 1. 先查询该批次涉及的所有股票代码
    const stocksInBatch = await db
      .select({
        stockCode: holdingSnapshots.stockCode,
      })
      .from(holdingSnapshots)
      .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.batchId, batchId)))
      .groupBy(holdingSnapshots.stockCode);

    // 2. 删除该批次的快照记录
    const result = await db
      .delete(holdingSnapshots)
      .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.batchId, batchId)));

    const deletedCount = result.affectedRows || 0;
    logger.info(`删除快照批次: batchId=${batchId}, 影响行数=${deletedCount}`);

    // 3. 级联删除关联的复盘记录（软删除）
    const relatedReviews = await db
      .select({ id: reviewRecords.id })
      .from(reviewRecords)
      .where(and(
        eq(reviewRecords.userId, userId),
        eq(reviewRecords.batchId, batchId),
        isNull(reviewRecords.deletedAt)
      ));

    if (relatedReviews.length > 0) {
      const reviewIds = relatedReviews.map(r => r.id);
      await db
        .update(reviewRecords)
        .set({
          deletedAt: new Date(),
          deletedBy: 'batch-delete',
          updatedAt: new Date(),
        })
        .where(inArray(reviewRecords.id, reviewIds));
      logger.info(`级联删除关联的复盘记录: batchId=${batchId}, reviewIds=${reviewIds.join(',')}`);
    }

    // 4. 对批次中的每只股票，检查是否还有任何快照记录
    if (stocksInBatch.length > 0) {
      for (const { stockCode } of stocksInBatch) {
        const remaining = await db
          .select({ count: sql<number>`COUNT(*)` })
          .from(holdingSnapshots)
          .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.stockCode, stockCode)));

        const remainingCount = Number(remaining[0]?.count) || 0;
        if (remainingCount === 0) {
          // 该股票没有任何快照了 → 软删除关联的交易记录
          await db
            .update(trades)
            .set({
              deletedAt: new Date(),
              deletedBy: 'batch-delete',
            })
            .where(
              and(
                eq(trades.userId, userId),
                eq(trades.stockCode, stockCode),
                isNull(trades.deletedAt)
              )
            );
          logger.info(`清理关联交易记录: stockCode=${stockCode}, batchId=${batchId}`);

          // 查询清零前的 stock_pool 状态，记录被清零的历史数据（若该股票仍有持仓）
          const [poolBefore] = await db
            .select()
            .from(stockPool)
            .where(and(
              eq(stockPool.userId, userId),
              eq(stockPool.stockCode, stockCode),
              isNull(stockPool.deletedAt)
            ))
            .limit(1);

          if (poolBefore && (poolBefore.quantity || 0) > 0) {
            await db.insert(clearedHoldingsHistory).values({
              uuid: generateUuid(),
              userId,
              stockCode: poolBefore.stockCode,
              stockName: poolBefore.stockName,
              stockSource: poolBefore.stockSource || null,
              quantity: poolBefore.quantity || 0,
              costPrice: poolBefore.costPrice?.toString() ?? null,
              latestPrice: poolBefore.latestPrice?.toString() ?? null,
              marketValue: poolBefore.marketValue?.toString() ?? null,
              totalCost: poolBefore.totalCost?.toString() ?? null,
              unrealizedPnl: poolBefore.unrealizedPnl?.toString() ?? null,
              pnlRatio: poolBefore.pnlRatio?.toString() ?? null,
              highestProfit: poolBefore.highestProfit?.toString() ?? null,
              currentDrawdown: poolBefore.currentDrawdown?.toString() ?? null,
              roundNumber: poolBefore.version ?? null,
              closeDate: new Date(),
              batchId,
              reason: 'BATCH_DELETED',
            });
            logger.info(`批次删除清零已记录历史: stockCode=${stockCode}, batchId=${batchId}`);
          }

          // 同步清零 stock_pool（无快照残留，股池数据也清空）
          await db
            .update(stockPool)
            .set({
              quantity: 0,
              latestPrice: '0',
              costPrice: '0',
              marketValue: '0',
              unrealizedPnl: '0',
              pnlRatio: '0',
              highestProfit: '0',
              currentDrawdown: '0',
              highestPrice: '0',
              stockSource: null,  // 清零时同时清空股票来源
              updatedAt: new Date(),
            })
            .where(and(
              eq(stockPool.userId, userId),
              eq(stockPool.stockCode, stockCode),
              isNull(stockPool.deletedAt)
            ));
          logger.info(`股池已清零: stockCode=${stockCode}（无快照残留）`);
        } else {
          // 还有剩余快照 → 用最新快照更新 stock_pool
          const latestSnapshot = await db
            .select()
            .from(holdingSnapshots)
            .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.stockCode, stockCode)))
            .orderBy(desc(holdingSnapshots.snapshotDate))
            .limit(1);

          if (latestSnapshot.length > 0) {
            const snap = latestSnapshot[0];
            await db
              .update(stockPool)
              .set({
                quantity: snap.quantity,
                latestPrice: snap.latestPrice,
                costPrice: snap.costPrice,
                marketValue: snap.marketValue,
                unrealizedPnl: snap.unrealizedPnl,
                pnlRatio: snap.pnlRatio,
                highestProfit: snap.highestProfit,
                currentDrawdown: snap.currentDrawdown,
                highestPrice: snap.highestPrice,
                updatedAt: new Date(),
              })
              .where(and(
                eq(stockPool.userId, userId),
                eq(stockPool.stockCode, stockCode),
                isNull(stockPool.deletedAt)
              ));
            logger.info(`股池已恢复: stockCode=${stockCode}（从最新快照 ${snap.batchId} 恢复）`);
          }
        }
      }
    }

    return deletedCount;
  }

  /**
   * 查询指定日期（YYYY-MM-DD）已存在的快照批次（同用户）
   * 仅统计 quantity > 0 的真实持仓记录，排除 handleUnuploadedStocks 写入的零值记录
   * @param dateStr 快照日期 YYYY-MM-DD
   */
  private async findBatchesByDate(userId: number, dateStr: string) {
    const db = getDb();
    const results = await db
      .select({
        batchId: holdingSnapshots.batchId,
        snapshotDate: holdingSnapshots.snapshotDate,
        stockCount: sql<number>`COUNT(*)`,
        title: sql<string>`MAX(${holdingSnapshots.title})`,
      })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        ne(holdingSnapshots.batchId, ''),
        gt(holdingSnapshots.quantity, 0),
        gte(holdingSnapshots.snapshotDate, new Date(`${dateStr}T00:00:00`)),
        lte(holdingSnapshots.snapshotDate, new Date(`${dateStr}T23:59:59`)),
      ))
      .groupBy(holdingSnapshots.batchId, holdingSnapshots.snapshotDate)
      .orderBy(desc(holdingSnapshots.snapshotDate));
    return results;
  }

  /**
   * 上传快照同日预检：一个日期只能有一个快照
   * 返回该日期是否已有批次、最新批次信息及是否已关联复盘（覆盖后复盘将被删除）
   * @param dateStr 快照日期 YYYY-MM-DD
   */
  async checkSnapshotDate(userId: number, dateStr: string): Promise<SnapshotDateCheckResult> {
    logger.info(`[checkSnapshotDate] userId=${userId}, date=${dateStr} 开始同日预检`);
    const batches = await this.findBatchesByDate(userId, dateStr);
    if (batches.length === 0) {
      logger.info(`[checkSnapshotDate] userId=${userId}, date=${dateStr} 无同日快照，返回 exists=false`);
      return { exists: false, snapshotDate: dateStr };
    }
    logger.info(
      `[checkSnapshotDate] userId=${userId}, date=${dateStr} 命中 ${batches.length} 个批次: ` +
      batches.map(b => `${b.batchId}(条数=${b.stockCount}, 标题=${b.title || '无'})`).join(' | ')
    );
    const latest = batches[0];
    // 检查最新批次是否已关联复盘（未软删）
    const db = getDb();
    const reviews = await db
      .select({ id: reviewRecords.id })
      .from(reviewRecords)
      .where(and(
        eq(reviewRecords.userId, userId),
        eq(reviewRecords.batchId, latest.batchId),
        isNull(reviewRecords.deletedAt),
      ))
      .limit(1);
    const result: SnapshotDateCheckResult = {
      exists: true,
      batchId: latest.batchId,
      snapshotDate: dateStr,
      stockCount: Number(latest.stockCount) || 0,
      title: latest.title || '',
      reviewExists: reviews.length > 0,
    };
    logger.info(
      `[checkSnapshotDate] userId=${userId}, date=${dateStr} 返回 exists=true, batchId=${result.batchId}, ` +
      `stockCount=${result.stockCount}, title=${result.title || '无'}, reviewExists=${result.reviewExists}`
    );
    return result;
  }

  /**
   * 删除指定日期（YYYY-MM-DD）的所有快照批次（覆盖上传前清理旧数据）
   * @param dateStr 快照日期 YYYY-MM-DD
   * @returns 清理的记录数
   */
  private async deleteBatchesByDate(userId: number, dateStr: string): Promise<number> {
    const db = getDb();
    const batches = await db
      .select({ batchId: holdingSnapshots.batchId })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        ne(holdingSnapshots.batchId, ''),
        gte(holdingSnapshots.snapshotDate, new Date(`${dateStr}T00:00:00`)),
        lte(holdingSnapshots.snapshotDate, new Date(`${dateStr}T23:59:59`)),
      ))
      .groupBy(holdingSnapshots.batchId);

    logger.info(
      `[deleteBatchesByDate] userId=${userId}, date=${dateStr} 待清理批次列表: ` +
      (batches.length ? batches.map(b => b.batchId).join(' | ') : '（无）')
    );

    let clearedCount = 0;
    for (const { batchId } of batches) {
      logger.info(`[deleteBatchesByDate] userId=${userId}, date=${dateStr} 开始删除批次 ${batchId}`);
      const deleted = await this.deleteBatchInternal(userId, batchId);
      clearedCount += deleted;
      logger.info(`[deleteBatchesByDate] userId=${userId}, date=${dateStr} 批次 ${batchId} 删除完成，删除 ${deleted} 条`);
    }
    logger.info(`[deleteBatchesByDate] userId=${userId}, date=${dateStr} 全部清理完成，累计删除 ${clearedCount} 条`);
    return clearedCount;
  }

  /**
   * 构建「该日期已有快照」业务错误（code 4092），供控制器返回给前端识别并提示覆盖
   */
  private buildSnapshotDateExistsError(dateStr: string, batches: Array<{ batchId: string; stockCount: number | string; title: string | null }>): Error & { code: number } {
    const latest = batches[0];
    const title = latest.title ? `（标题：${latest.title}）` : '';
    const message = `快照日期 ${dateStr} 已存在 ${batches.length} 个批次${title}，请确认是否覆盖后再上传。`;
    return Object.assign(new Error(message), { code: 4092 });
  }

  /**
   * 处理已持有但本次未上传的股票
   * 对比本次上传的股票列表和 stock_pool 中已持有的股票，
   * 将不在上传列表中的股票数量和最高利润设为 0，
   * 并向 holding_snapshots 插入一条 quantity=0 的快照记录
   * @param uploadedStockCodes 本次上传的股票代码列表
   * @param batchId 当前上传批次ID
   * @param snapshotDate 当前快照日期
   */
  private async handleUnuploadedStocks(userId: number, uploadedStockCodes: string[], batchId: string, snapshotDate: Date): Promise<void> {
    const db = getDb();

    // 1. 获取当前已持有的股票列表（从 stock_pool 查询，quantity > 0）
    const heldStocks = await db
      .select({
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
        stockSource: stockPool.stockSource,
        quantity: stockPool.quantity,
        costPrice: stockPool.costPrice,
        latestPrice: stockPool.latestPrice,
        marketValue: stockPool.marketValue,
        // stock_pool 无 totalCost 列，成本总额由 quantity × costPrice 计算
        unrealizedPnl: stockPool.unrealizedPnl,
        pnlRatio: stockPool.pnlRatio,
        highestProfit: stockPool.highestProfit,
        currentDrawdown: stockPool.currentDrawdown,
        version: stockPool.version,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        gt(stockPool.quantity, 0),
        isNull(stockPool.deletedAt)
      ));

    // 2. 找出已持有但本次未上传的股票
    const unuploadedStocks = heldStocks.filter(
      h => !uploadedStockCodes.includes(h.stockCode)
    );

    if (unuploadedStocks.length === 0) {
      return; // 没有未上传的股票，无需处理
    }

    // 2.5 记录被清零的历史数据（清零前状态快照，用于历史盈亏统计）
    for (const stock of unuploadedStocks) {
      await db.insert(clearedHoldingsHistory).values({
        uuid: generateUuid(),
        userId,
        stockCode: stock.stockCode,
        stockName: stock.stockName,
        stockSource: stock.stockSource || null,
        quantity: stock.quantity || 0,
        costPrice: stock.costPrice?.toString() ?? null,
        latestPrice: stock.latestPrice?.toString() ?? null,
        marketValue: stock.marketValue?.toString() ?? null,
        // stock_pool 无 totalCost 列，成本总额由 quantity × costPrice 就地计算
        totalCost: stock.quantity && stock.costPrice
          ? (Math.round(stock.quantity * Number(stock.costPrice) * 100) / 100).toString()
          : null,
        unrealizedPnl: stock.unrealizedPnl?.toString() ?? null,
        pnlRatio: stock.pnlRatio?.toString() ?? null,
        highestProfit: stock.highestProfit?.toString() ?? null,
        currentDrawdown: stock.currentDrawdown?.toString() ?? null,
        roundNumber: stock.version ?? null,
        closeDate: snapshotDate,
        batchId,
        reason: 'UPLOAD_NOT_INCLUDED',
      });
    }
    logger.info(`未上传股票清零，已记录历史: ${unuploadedStocks.map(s => s.stockCode).join(', ')}`);

    // 3. 将未上传的股票数量和最高利润设为 0，版本号自增（开启新轮次）
    const unuploadedCodes = unuploadedStocks.map(s => s.stockCode);

    await db
      .update(stockPool)
      .set({
        quantity: 0,
        highestProfit: '0',
        currentDrawdown: '0',
        highestPrice: '0',
        latestPrice: '0',
        marketValue: '0',
        unrealizedPnl: '0',
        pnlRatio: '0',
        roundHoldingCost: '0',
        // 开新轮次时清空锁定与欠缺备注，避免旧轮锁定带到下一轮
        stockLock: null,
        amountLock: null,
        remark: null,
        version: sql`version + 1`,  // ★ 清仓时版本号+1，下次上传从新轮次开始
        stockSource: null,  // 清零时同时清空股票来源
        updatedAt: new Date(),
      })
      .where(and(
        eq(stockPool.userId, userId),
        inArray(stockPool.stockCode, unuploadedCodes),
        isNull(stockPool.deletedAt)
      ));

    // 4. 向 holding_snapshots 插入 quantity=0 的快照记录
    //    确保 calculateHoldingsFromSnapshots 能正确排除这些股票
    for (const stock of unuploadedStocks) {
      await db.insert(holdingSnapshots).values({
        uuid: generateUuid(),
        userId,
        batchId,
        snapshotDate,
        stockCode: stock.stockCode,
        stockName: stock.stockName,
        quantity: 0,
        latestPrice: '0',
        costPrice: '0',
        marketValue: '0',
        totalCost: '0',
        dailyHoldingCost: '0',
        roundHoldingCost: '0',
        unrealizedPnl: '0',
        pnlRatio: '0',
        highestProfit: '0',
        currentDrawdown: '0',
        highestPrice: '0',
      });
    }

    logger.info(`未上传股票已清零: ${unuploadedCodes.join(', ')}，已写入 ${unuploadedStocks.length} 条零值快照`);
  }

  /**
   * 读取日资金持有成本费率（万分之）
   * 配置禁用 → 0；缺失或非法 → 默认 5
   */
  private async resolveHoldingCostRate(): Promise<number> {
    const cfg = await sysConfigService.getByKey('daily_holding_cost_rate');
    if (!cfg) return 5;
    if (cfg.enabled === false) return 0;
    const parsed = Number(cfg.configValue);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 5;
  }

  /**
   * 计算本轮累计资金持有成本（含当天）
   * 本轮起点：最近一条 quantity=0 快照之后；按自然日去重，取每日最后一次 daily_holding_cost
   */
  private async calcRoundHoldingCost(
    userId: number,
    stockCode: string,
    snapshotDate: Date,
    todayDailyCost: number
  ): Promise<number> {
    const db = getDb();
    const todayKey = formatLocalDate(snapshotDate);

    // 最近清仓快照（本轮起点）
    const cleared = await db
      .select({ snapshotDate: holdingSnapshots.snapshotDate })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        eq(holdingSnapshots.stockCode, stockCode),
        eq(holdingSnapshots.quantity, 0),
      ))
      .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
      .limit(1);

    const conditions: any[] = [
      eq(holdingSnapshots.userId, userId),
      eq(holdingSnapshots.stockCode, stockCode),
      gt(holdingSnapshots.quantity, 0),
    ];
    if (cleared.length > 0) {
      conditions.push(gt(holdingSnapshots.snapshotDate, cleared[0].snapshotDate));
    }

    const history = await db
      .select({
        snapshotDate: holdingSnapshots.snapshotDate,
        dailyHoldingCost: holdingSnapshots.dailyHoldingCost,
        id: holdingSnapshots.id,
      })
      .from(holdingSnapshots)
      .where(and(...conditions))
      .orderBy(asc(holdingSnapshots.snapshotDate), asc(holdingSnapshots.id));

    // 按自然日取最后一次当天成本
    const dayMap = new Map<string, number>();
    for (const row of history) {
      const d = row.snapshotDate instanceof Date
        ? formatLocalDate(row.snapshotDate)
        : String(row.snapshotDate).slice(0, 10);
      dayMap.set(d, Number(row.dailyHoldingCost) || 0);
    }
    // 覆盖/写入今天
    dayMap.set(todayKey, todayDailyCost);

    let sum = 0;
    for (const v of dayMap.values()) {
      sum += v;
    }
    return Math.round(sum * 100) / 100;
  }

  /**
   * 网格交易档位推荐算法（按证券类型分流）
   * 根据成本价与现价的涨跌幅，结合对应类型的网格交易字典档位，自动推荐档位
   * @param stockCode 证券代码（用于识别类型）
   * @param costPrice 成本价
   * @param latestPrice 最新价
   * @returns 推荐档位值（如 "3.2/3"），无法计算时返回 null
   */
  private async calculateGridTier(stockCode: string, costPrice: number, latestPrice: number): Promise<string | null> {
    if (!stockCode || !costPrice || costPrice <= 0 || !latestPrice || latestPrice <= 0) return null

    // 1. 识别证券类型，选择对应字典
    const securityType = classifySecurityType(stockCode)
    const dictKeyMap: Record<string, string> = {
      'ETF': 'grid_trading_etf',
      'CB': 'grid_trading_cb',
      'STOCK': 'grid_trading',
    }
    const dictKey = dictKeyMap[securityType] || 'grid_trading'

    // 2. 计算涨跌幅（绝对值）
    const changeRate = Math.abs((latestPrice - costPrice) / costPrice) * 100

    // 3. 获取对应类型的字典项（按 sort 升序，仅已启用）
    const db = getDb()
    let dictItems = await db
      .select({ dictValue: dataDicts.dictValue, sort: dataDicts.sort })
      .from(dataDicts)
      .where(and(
        eq(dataDicts.dictKey, dictKey),
        eq(dataDicts.enabled, true as any),
        isNull(dataDicts.deletedAt)
      ))
      .orderBy(asc(dataDicts.sort))

    // 未找到类型字典时回退到股票字典
    if (!dictItems.length && dictKey !== 'grid_trading') {
      const fallbackItems = await db
        .select({ dictValue: dataDicts.dictValue, sort: dataDicts.sort })
        .from(dataDicts)
        .where(and(
          eq(dataDicts.dictKey, 'grid_trading'),
          eq(dataDicts.enabled, true as any),
          isNull(dataDicts.deletedAt)
        ))
        .orderBy(asc(dataDicts.sort))
      if (!fallbackItems.length) return null
      dictItems = fallbackItems
    }

    if (!dictItems.length) return null

    // 4. 读取 grid_trading_count 配置值（默认 2）
    const configs = await db
      .select({ configValue: sysConfigs.configValue })
      .from(sysConfigs)
      .where(and(
        eq(sysConfigs.configKey, 'grid_trading_count'),
        eq(sysConfigs.enabled, true as any)
      ))
      .limit(1)
    const tradeCount = Number(configs[0]?.configValue) || 2

    // 5. 逐档位累加 (sell + buy) * tradeCount，第一个满足的即为推荐档位
    let cumulative = 0
    for (const item of dictItems) {
      const [sellStr, buyStr] = item.dictValue.split('/')
      const sell = Number(sellStr) || 0
      const buy = Number(buyStr) || 0
      cumulative += (sell + buy) * tradeCount
      if (cumulative >= changeRate) {
        return item.dictValue
      }
    }

    // 6. 所有档位都不满足，返回最后一个
    return dictItems[dictItems.length - 1].dictValue
  }

  /**
   * 锁定检查：判断股票/金额锁定是否满足
   * 上传快照后调用，若锁定值大于实际值则更新 stockStatus="欠缺" 并设置 remark
   * 注意：当前状态为"试探"时跳过覆盖（试探阶段不标记欠缺）
   */
  private async checkLockConstraints(userId: number, stockCode: string): Promise<void> {
    const db = getDb();
    const [record] = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);

    if (!record) return;

    // 试探阶段跳过锁定检查（新股票/重新买入不标记欠缺）
    if (record.stockStatus === '试探') return;

    const stockLock = record.stockLock;
    const amountLock = record.amountLock ? Number(record.amountLock) : null;
    const quantity = record.quantity || 0;
    const marketValue = record.marketValue ? Number(record.marketValue) : 0;

    let newStatus: string | null = null;
    let newRemark: string | null = null;

    // 检查股票锁定
    if (stockLock && stockLock > 0 && quantity < stockLock) {
      newStatus = '欠缺';
      newRemark = `股票欠缺${stockLock - quantity}股`;
    }

    // 检查金额锁定（仅在股票锁定未触发时检查）
    if (!newStatus && amountLock && amountLock > 0 && marketValue < amountLock) {
      newStatus = '欠缺';
      newRemark = `金额欠缺${(amountLock - marketValue).toFixed(2)}元`;
    }

    if (newStatus) {
      await db
        .update(stockPool)
        .set({ stockStatus: newStatus, remark: newRemark, updatedAt: new Date() })
        .where(and(eq(stockPool.id, record.id), eq(stockPool.userId, userId)));
      logger.info(`锁定检查: ${stockCode} → ${newRemark}`);
    } else if (record.remark) {
      // 已满足条件，清除之前的欠缺备注（不恢复 stockStatus，保留用户手动设置的状态）
      await db
        .update(stockPool)
        .set({ remark: null, updatedAt: new Date() })
        .where(eq(stockPool.id, record.id));
    }
  }

  /**
   * 检查股票是否应设为"试探"状态
   * 条件：新股票（stock_pool 无记录）或之前已清仓（quantity = 0）
   * @param stockCode 股票代码
   * @returns 应设为"试探"时返回 '试探'，否则返回 null
   */
  private async checkProbeStatus(userId: number, stockCode: string): Promise<string | null> {
    const db = getDb();

    const [record] = await db
      .select({ quantity: stockPool.quantity })
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);

    if (!record) {
      // stock_pool 无记录 → 新股票 → 设为试探
      return '试探';
    }

    if (Number(record.quantity) === 0) {
      // 之前已清仓（quantity = 0）→ 重新买入 → 设为试探
      return '试探';
    }

    // 已有正常持仓 → 无需试探
    return null;
  }

  /**
   * 检查股票是否满足解除"试探"状态的条件
   * 条件：holding_snapshots 中该股票至少有 3 个不同批次（quantity > 0）的记录
   * @param stockCode 股票代码
   * @returns 满足解除条件返回 true，否则返回 false
   */
  private async checkProbeResolution(userId: number, stockCode: string): Promise<boolean> {
    const db = getDb();

    // 统计该股票不同批次的记录数（仅统计 quantity > 0 的真实持仓）
    const result = await db
      .select({ batchCount: sql<number>`COUNT(DISTINCT ${holdingSnapshots.batchId})` })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.stockCode, stockCode),
        gt(holdingSnapshots.quantity, 0)
      ));

    const batchCount = Number(result[0]?.batchCount) || 0;
    return batchCount >= 3;
  }

  /**
   * 应用试探状态逻辑
   * 1. 新股票/清仓后重新买入 → 设为"试探"
   * 2. 当前已是"试探"且不足3次上传 → 保持"试探"
   * 3. 当前已是"试探"且满足3次上传 → 解除试探，使用正常评估结果
   * @param stockCode 股票代码
   * @param normalStatus calculateProfitMetrics 正常评估的状态
   * @param normalDangerLevel 正常评估的危险等级
   * @returns 最终状态和危险等级
   */
  private async applyProbeLogic(
    userId: number,
    stockCode: string,
    normalStatus: string,
    normalDangerLevel: string
  ): Promise<{ stockStatus: string; dangerLevel: string }> {
    // a. 检查是否应设为试探（新股票/重新买入）
    const probeStatus = await this.checkProbeStatus(userId, stockCode);
    if (probeStatus) {
      return { stockStatus: probeStatus, dangerLevel: 'safe' };
    }

    // b. 查询当前 stock_pool 中的持股状态
    const db = getDb();
    const [record] = await db
      .select({ stockStatus: stockPool.stockStatus })
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);

    const currentStatus = record?.stockStatus;

    // c. 若当前已是"试探"，检查是否满足解除条件
    if (currentStatus === '试探') {
      const resolved = await this.checkProbeResolution(userId, stockCode);
      if (!resolved) {
        // 不足3次上传 → 保持试探
        return { stockStatus: '试探', dangerLevel: 'safe' };
      }
      // 满足3次 → 解除试探，使用正常评估结果
    }

    // d. 其他情况 → 保留正常评估结果
    return { stockStatus: normalStatus, dangerLevel: normalDangerLevel };
  }

  /**
   * 计算完整利润指标（最高盈利、回撤、持股状态）
   * 一次性计算所有衍生指标，供 holding_snapshots 和 stock_pool 复用
   */
  private async calculateProfitMetrics(
    userId: number,
    stockCode: string, stockName: string,
    quantity: number, costPrice: number, latestPrice: number,
    marketValue: number, unrealizedPnl: number, pnlRatio: number
  ): Promise<{
    highestProfit: number;
    currentDrawdown: number;
    highestPrice: number;
    warningLine: number | null;
    withdrawalLine: number | null;
    warningPrice: number;
    withdrawalPrice: number;
    stockStatus: string;
    dangerLevel: string;
    dkStatus: string | null;
    /** BOLL指标（上区/下区/持续突破/持续下跌，从 stock_pool 读取用户配置的值） */
    bollStatus: string | null;
    /** SKDJ指标（金叉/趋势向上/死叉/趋势向下，从 stock_pool 读取用户配置的值） */
    skdjStatus: string | null;
    /** MACD指标（零上金叉/零下金叉/红柱放大/趋势向上/零上死叉/零下死叉/绿柱缩短/趋势向下/顶背离/底背离） */
    macdStatus: string | null;
    /** 量能状态（放量上涨/放量下跌/缩量上涨/缩量下跌/平量/天量/地量/放量滞涨） */
    volumeStatus: string | null;
    /** 是否盈利（highestProfit >= profit_buffer_threshold 且 highestProfit > 0） */
    isProfit: boolean;
  }> {
    const db = getDb();

    // 1. 查询已有的股池记录（获取历史最高价和最高盈利）
    const existing = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);

    // 读取用户在策略配置中设置的 DK状态（上传快照时记录到 holding_snapshots 作为每日历史）
    const dkStatus = existing.length > 0 ? (existing[0].dkStatus as string | null) : null;
    // 读取用户在股票指标中设置的 BOLL指标（上传快照时记录到 holding_snapshots 作为每日历史）
    const bollStatus = existing.length > 0 ? (existing[0].bollStatus as string | null) : null;
    // 读取用户在股票指标中设置的 SKDJ指标（上传快照时记录到 holding_snapshots 作为每日历史）
    const skdjStatus = existing.length > 0 ? (existing[0].skdjStatus as string | null) : null;
    // 读取用户在股票指标中设置的 MACD指标（上传快照时记录到 holding_snapshots 作为每日历史）
    const macdStatus = existing.length > 0 ? (existing[0].macdStatus as string | null) : null;
    // 读取用户在股票指标中设置的量能状态（上传快照时记录到 holding_snapshots 作为每日历史）
    const volumeStatus = existing.length > 0 ? (existing[0].volumeStatus as string | null) : null;

    // 2. 读取 stock_prices 表的最高价
    const priceRecord = await db
      .select({ highestPrice: stockPrices.highestPrice })
      .from(stockPrices)
      .where(eq(stockPrices.stockCode, stockCode))
      .limit(1);
    const dbHighestPrice = Number(priceRecord[0]?.highestPrice) || 0;
    const previousHighestPrice = existing.length > 0 ? Number(existing[0].highestPrice) || 0 : 0;

    // 3. 计算最高价（三者取最大）
    const highestPrice = Math.max(dbHighestPrice, previousHighestPrice, latestPrice);

    // 4. 用本次快照的实际盈亏（市值-成本总额）与历史最高比较取最大值
    const existingHighestProfit = existing.length > 0 ? Number(existing[0].highestProfit) || 0 : 0;
    const highestProfit = Math.max(existingHighestProfit, unrealizedPnl);

    // 6. 计算当前跌落（基于最高盈利和当前盈利的差距）
    // 如果最高盈利 > 0：计算盈利回撤比例
    // 如果最高盈利 <= 0：直接用当前亏损的绝对值作为跌落
    let currentDrawdown: number;
    if (highestProfit > 0) {
      currentDrawdown = ((highestProfit - unrealizedPnl) / highestProfit) * 100;
    } else {
      // 最高盈利为 0 或负数时，直接用当前亏损的绝对值
      currentDrawdown = pnlRatio;
    }

    // 7. 读取缓冲区阈值，判定盈利/亏损模式（提前到 warningLine 读取之前）
    //    缓冲区阈值从 sys_configs.profit_buffer_threshold 读取（默认 100 元）
    //    - highestProfit >= profitBuffer → 盈利模式（用 pullback_line 字典 40_70）
    //    - highestProfit < profitBuffer  → 亏损模式（用 pullback_line_loss 字典 6_10）
    const PROFIT_BUFFER_DEFAULT = 100;
    let profitBuffer = PROFIT_BUFFER_DEFAULT;
    try {
      const bufferCfg = await sysConfigService.getByKey('profit_buffer_threshold');
      if (bufferCfg && bufferCfg.enabled) {
        const parsed = parseFloat(bufferCfg.configValue);
        if (!Number.isNaN(parsed) && parsed >= 0) profitBuffer = parsed;
      }
    } catch (e) {
      logger.warn('读取 profit_buffer_threshold 配置失败，使用默认值 100');
    }

    const totalCost = Math.round(quantity * costPrice * 100) / 100;
    const useProfitAnchor = highestProfit >= profitBuffer;
    // 是否盈利：highestProfit >= profitBuffer 且 highestProfit > 0（清零时自动变回 false）
    const isProfit = highestProfit > 0 && useProfitAnchor;

    // 8. 按模式读取警戒线/撤离线（强制用对应字典默认值，不读 stock_pool 旧值）
    //    盈利模式：pullback_line 字典（默认 40_70）
    //    亏损模式：pullback_line_loss 字典（默认 6_10）
    let warningLine: number, withdrawalLine: number;
    if (useProfitAnchor) {
      // 盈利模式：读 pullback_line 字典默认值
      const pullbackDefaults = await dataDictService.getPullbackLineDefaults();
      warningLine = Number(pullbackDefaults.warningLine);
      withdrawalLine = Number(pullbackDefaults.withdrawalLine);
    } else {
      // 亏损模式：强制使用 pullback_line_loss 字典默认值
      const lossDefaults = await dataDictService.getPullbackLineLossDefaults();
      warningLine = Number(lossDefaults.warningLine);
      withdrawalLine = Number(lossDefaults.withdrawalLine);
    }

    // 9. 同步写回 stock_pool（让前端显示的 warningLine/withdrawalLine 与当前模式一致）
    //    这样股票从亏损转盈利时，stock_pool 字段会自动从 6/10 更新为 40/70，反之亦然
    //    注意：此操作会覆盖用户在 RiskConfigDialog 手动配置的值，这是用户期望的行为
    await db
      .update(stockPool)
      .set({
        warningLine: warningLine.toFixed(2),
        withdrawalLine: withdrawalLine.toFixed(2),
        updatedAt: new Date(),
      })
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));

    // ★ 10. 基于最高盈利回撤比例 + 价格从最高点跌落重新评估持股状态
    const stockStatus = await this.evaluateStockStatus(
      userId, stockCode, highestProfit, unrealizedPnl, warningLine, withdrawalLine, pnlRatio, currentDrawdown
    );

    // 11. 计算危险等级
    let dangerLevel = 'safe';
    if (stockStatus === '撤离') dangerLevel = 'danger';
    else if (stockStatus === '紧急') dangerLevel = 'warning';

    // ★ 12. 计算警戒价格和撤离价格（每股价格）
    // 双分支公式：根据"最高盈利金额"是否达到缓冲区阈值切换锚点
    //   盈利逻辑（highestProfit >= bufferThreshold）：
    //     warningPnl = highestProfit × (100 - 警戒线) / 100
    //     withdrawalPnl = highestProfit × (100 - 撤离线) / 100
    //   亏损逻辑（highestProfit < bufferThreshold）：
    //     warningPnl = -totalCost × 警戒线 / 100
    //     withdrawalPnl = -totalCost × 撤离线 / 100
    //   然后转换为每股价格：warningPrice = costPrice + warningPnl / quantity
    // 说明：
    //   - 警戒线/撤离线按模式从对应字典读取（盈利 pullback_line，亏损 pullback_line_loss）
    //   - 盈利锚点用 highestProfit（历史最高盈利金额），与图表 Y 轴单位一致
    //   - 亏损锚点用 totalCost（成本总额），语义为"从成本价下跌 line%"
    //   - highestProfit 为负或 0 时，必然走亏损逻辑
    let warningPnl: number, withdrawalPnl: number;
    if (useProfitAnchor) {
      // 盈利逻辑：从最高盈利回撤
      warningPnl = highestProfit * (100 - warningLine) / 100;
      withdrawalPnl = highestProfit * (100 - withdrawalLine) / 100;
    } else {
      // 亏损逻辑：从成本回撤（亏损 line% 的成本）
      warningPnl = -totalCost * warningLine / 100;
      withdrawalPnl = -totalCost * withdrawalLine / 100;
    }

    let warningPrice: number, withdrawalPrice: number;
    if (quantity > 0) {
      warningPrice = Math.round((costPrice + warningPnl / quantity) * 1000) / 1000;
      withdrawalPrice = Math.round((costPrice + withdrawalPnl / quantity) * 1000) / 1000;
    } else {
      // 无持仓时无法计算每股价格
      warningPrice = 0;
      withdrawalPrice = 0;
    }

    return {
      highestProfit: Math.round(highestProfit * 100) / 100,
      currentDrawdown: Math.round(currentDrawdown * 100) / 100,
      highestPrice,
      warningLine,
      withdrawalLine,
      warningPrice,
      withdrawalPrice,
      stockStatus,
      dangerLevel,
      dkStatus,
      bollStatus,
      skdjStatus,
      macdStatus,
      volumeStatus,
      isProfit,
    };
  }

  /**
   * 分析股价趋势（连涨/连跌/横盘/无）
   * 基于 holding_snapshots.latestPrice 历史序列 + 本次价格
   * 横盘振幅阈值从 sys_configs.trend_flat_threshold 读取（默认 4%）
   * @param stockCode 股票代码
   * @param currentLatestPrice 本次上传的最新价
   * @returns { trendType, trendDays }
   */
  private async analyzePriceTrend(
    userId: number,
    stockCode: string,
    currentLatestPrice: number
  ): Promise<{ trendType: string; trendDays: number }> {
    const db = getDb();

    // ★ 读取横盘振幅阈值配置（缺失/禁用/无效时回退到默认 4）
    const FLAT_THRESHOLD_DEFAULT = 4;
    let flatThreshold = FLAT_THRESHOLD_DEFAULT;
    try {
      const cfg = await sysConfigService.getByKey('trend_flat_threshold');
      if (cfg && cfg.enabled) {
        const parsed = parseFloat(cfg.configValue);
        if (!Number.isNaN(parsed) && parsed > 0) flatThreshold = parsed;
      }
    } catch (e) {
      logger.warn('读取 trend_flat_threshold 配置失败，使用默认值 4');
    }

    // 取最近 29 条历史快照（不含本次），按时间降序
    const history = await db
      .select({ latestPrice: holdingSnapshots.latestPrice, snapshotDate: holdingSnapshots.snapshotDate })
      .from(holdingSnapshots)
      .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.stockCode, stockCode)))
      .orderBy(desc(holdingSnapshots.snapshotDate))
      .limit(29);

    if (history.length === 0) {
      // 首次上传，无历史可比
      return { trendType: '无', trendDays: 0 };
    }

    // 组成完整价格序列（升序）：历史(反转) + 本次
    const prices = [
      ...history.reverse().map(h => Number(h.latestPrice)),
      currentLatestPrice,
    ];

    // 1. 连涨：统计连续上涨的次数（每次后一个价格严格大于前一个）
    // 语义：upDays 表示"上涨次数"，即 N+1 个数据点依次递增对应 upDays=N
    // 例：3 个数据点 A<B<C → upDays=2（2 次上涨）
    let upDays = 0;
    for (let i = prices.length - 1; i > 0; i--) {
      if (prices[i] > prices[i - 1]) upDays++;
      else break;
    }
    if (upDays >= 2) return { trendType: '连涨', trendDays: upDays };

    // 2. 连跌：统计连续下跌的次数（每次后一个价格严格小于前一个）
    // 语义：downDays 表示"下跌次数"，与 upDays 同理
    let downDays = 0;
    for (let i = prices.length - 1; i > 0; i--) {
      if (prices[i] < prices[i - 1]) downDays++;
      else break;
    }
    if (downDays >= 2) return { trendType: '连跌', trendDays: downDays };

    // 3. 横盘：从末尾往前累计窗口，振幅 (max-min)/min ≤ flatThreshold
    // flatDays 表示"横盘天数"，至少 3 天才判定为横盘
    let flatDays = 1;
    for (let i = prices.length - 1; i > 0; i--) {
      const window = prices.slice(i - 1); // 包含当前及之前所有候选
      const max = Math.max(...window);
      const min = Math.min(...window);
      if (min > 0 && (max - min) / min * 100 <= flatThreshold) flatDays++;
      else break;
    }
    if (flatDays >= 3) return { trendType: '横盘', trendDays: flatDays };

    return { trendType: '无', trendDays: 0 };
  }

  /**
   * 评估持股状态（仅基于盈亏指标，不再包含"试探"逻辑）
   * "试探"状态由 applyProbeLogic 单独控制
   * 优先级：人工评估状态 > 盈利回撤比例 > 价格从最高点跌落比例 > 当前盈亏率 > 默认持有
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

    // 1. 优先检查是否有最新评估状态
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

    // 2. 基于回撤比例评估（最高盈利回撤 + 价格从最高点跌落）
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

    // 2b. 检查价格从最高点跌落
    // 即使最高盈利很小或为 0，只要价格从最高点跌幅超过警戒线/撤离线，也应触发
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
      return '持有'; // 轻度亏损但未达紧急线，归为持有
    }

    // 5. 默认：持有（刚好持平）
    return '持有';
  }

  /**
   * 使用已计算的指标更新股池（避免重复计算）
   * 复用 calculateProfitMetrics 的计算结果，直接更新 stock_pool
   */
  private async upsertStockPoolWithMetrics(
    userId: number,
    stockCode: string, stockName: string,
    quantity: number, costPrice: number, latestPrice: number,
    marketValue: number, unrealizedPnl: number, pnlRatio: number,
    metrics: {
      highestProfit: number;
      currentDrawdown: number;
      highestPrice: number;
      warningLine: number | null;
      withdrawalLine: number | null;
      warningPrice: number;
      withdrawalPrice: number;
      stockStatus: string;
      dangerLevel: string;
      dkStatus: string | null;
      /** BOLL指标 */
      bollStatus: string | null;
      /** SKDJ指标 */
      skdjStatus: string | null;
      /** MACD指标 */
      macdStatus: string | null;
      /** 是否盈利 */
      isProfit: boolean;
    },
    trend: { trendType: string; trendDays: number },
    roundHoldingCost: number = 0
  ): Promise<void> {
    const db = getDb();
    // 从数据字典读取回跌线默认值（metrics 中缺失时兜底，虽然上游已修复但保留双重保险）
    const pullbackDefaults = await dataDictService.getPullbackLineDefaults();

    const existing = await db
      .select()
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);

    const poolData = {
      uuid: generateUuid(),
      stockCode, stockName,
      quantity, costPrice: costPrice.toString(),
      latestPrice: latestPrice.toString(), marketValue: marketValue.toString(),
      unrealizedPnl: unrealizedPnl.toString(), pnlRatio: pnlRatio.toString(),
      highestProfit: metrics.highestProfit.toString(),
      currentDrawdown: metrics.currentDrawdown.toString(),
      highestPrice: metrics.highestPrice.toString(),
      warningLine: metrics.warningLine ? metrics.warningLine.toString() : pullbackDefaults.warningLine,
      withdrawalLine: metrics.withdrawalLine ? metrics.withdrawalLine.toString() : pullbackDefaults.withdrawalLine,
      warningPrice: metrics.warningPrice?.toString() ?? null,
      withdrawalPrice: metrics.withdrawalPrice?.toString() ?? null,
      stockStatus: metrics.stockStatus,
      dangerLevel: metrics.dangerLevel,
      // DK状态
      dkStatus: metrics.dkStatus || null,
      // BOLL指标
      bollStatus: metrics.bollStatus || null,
      // SKDJ指标
      skdjStatus: metrics.skdjStatus || null,
      // MACD指标
      macdStatus: metrics.macdStatus || null,
      // 量能状态
      volumeStatus: metrics.volumeStatus || null,
      // 是否盈利
      isProfit: metrics.isProfit,
      // 本轮累计资金持有成本
      roundHoldingCost: roundHoldingCost.toString(),
      // 网格交易推荐档位（自动计算，按证券类型分流）
      gridTier: await this.calculateGridTier(stockCode, costPrice, latestPrice),
      // 股价趋势（每次上传时同步更新）
      trendType: trend.trendType,
      trendDays: trend.trendDays,
      updatedAt: new Date(),
    };

    if (existing.length > 0) {
      // UPDATE: 保留已有的 industry/note 不变，仅更新动态字段
      await db.update(stockPool).set(poolData).where(eq(stockPool.id, existing[0].id));
    } else {
      // INSERT: 首次创建
      await db.insert(stockPool).values({ ...poolData, userId, createdAt: new Date() } as any);
    }

    logger.info(`股池 upsert: ${stockCode} ${stockName}, 最高盈利=${metrics.highestProfit}, 当前跌落=${metrics.currentDrawdown}%`);
  }

  /**
   * 检查警戒线/撤离线并自动更新持股状态
   * @param stockCode 股票代码
   * @param pnlRatio 当前盈亏率
   */
  private async checkWarningAndUpdateStatus(userId: number, stockCode: string, pnlRatio: number): Promise<void> {
    const db = getDb();

    // 从 stock_pool 读取该股票当前的警戒线/撤离线/持股状态
    const configs = await db
      .select({
        warningLine: stockPool.warningLine,
        withdrawalLine: stockPool.withdrawalLine,
        stockStatus: stockPool.stockStatus,
      })
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)))
      .limit(1);

    if (!configs.length) {
      // 股票不存在，不检查
      return;
    }

    const config = configs[0];
    // 没有设置警戒线/撤离线时，自动检查无意义，跳过
    if (!config.warningLine && !config.withdrawalLine) return;

    // 计算亏损率（正数表示亏损百分比）
    const lossRatio = pnlRatio < 0 ? Math.abs(-pnlRatio) : 0;

    let newStatus: string | null = null;

    // 判断逻辑：撤离线 > 警戒线 > 盈利判断
    if (config.withdrawalLine !== null && lossRatio >= Number(config.withdrawalLine)) {
      newStatus = '撤离';
    } else if (config.warningLine !== null && lossRatio >= Number(config.warningLine)) {
      newStatus = '紧急';
    } else if (pnlRatio > 0) {
      // 盈利时自动设为"稳定"
      newStatus = '稳定';
    }

    if (newStatus && newStatus !== config.stockStatus) {
      await db
        .update(stockPool)
        .set({ stockStatus: newStatus, updatedAt: new Date() } as any)
        .where(and(eq(stockPool.stockCode, stockCode), eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));

      logger.info(`持股状态已更新: ${stockCode} → ${newStatus} (盈亏率: ${pnlRatio}%)`);
    }
  }

  /**
   * 获取单只股票的历史快照（按日期降序）
   * @param stockCode 股票代码
   */
  async getHistoryByStock(userId: number, stockCode: string): Promise<HoldingSnapshot[]> {
    const db = getDb();

    const records = await db
      .select()
      .from(holdingSnapshots)
      .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.stockCode, stockCode)))
      .orderBy(desc(holdingSnapshots.snapshotDate))
      .limit(100);

    return records.map(r => ({
      ...r,
      snapshotDate: r.snapshotDate instanceof Date
        ? formatLocalDate(r.snapshotDate)
        : String(r.snapshotDate),
      latestPrice: Number(r.latestPrice),
      costPrice: Number(r.costPrice),
      marketValue: Number(r.marketValue),
      totalCost: Number(r.totalCost),
      dailyHoldingCost: Number((r as any).dailyHoldingCost ?? 0),
      roundHoldingCost: Number((r as any).roundHoldingCost ?? 0),
      unrealizedPnl: Number(r.unrealizedPnl),
      pnlRatio: Number(r.pnlRatio),
    }));
  }

  /**
   * 重新计算单只股票的盈利指标和持股状态，并更新 stock_pool
   * 供 syncPrices 等外部流程调用
   * 注意：trend 也会基于最新价重新分析，确保股池趋势与最新价格同步
   */
  async recalculateHoldingMetrics(
    userId: number,
    stockCode: string, stockName: string,
    quantity: number, costPrice: number, latestPrice: number,
    marketValue: number, unrealizedPnl: number, pnlRatio: number
  ): Promise<void> {
    const metrics = await this.calculateProfitMetrics(
      userId, stockCode, stockName,
      quantity, costPrice, latestPrice,
      marketValue, unrealizedPnl, pnlRatio
    );
    // 重新分析趋势（基于最新价和历史快照），保证股池趋势数据同步更新
    const trend = await this.analyzePriceTrend(userId, stockCode, latestPrice);
    // 保留股池已有本轮累计持有成本（本方法不重新计持有成本）
    const db = getDb();
    const poolRows = await db
      .select({ roundHoldingCost: stockPool.roundHoldingCost })
      .from(stockPool)
      .where(and(eq(stockPool.userId, userId), eq(stockPool.stockCode, stockCode), isNull(stockPool.deletedAt)))
      .limit(1);
    const roundHoldingCost = poolRows[0] ? Number(poolRows[0].roundHoldingCost) || 0 : 0;
    await this.upsertStockPoolWithMetrics(
      userId, stockCode, stockName,
      quantity, costPrice, latestPrice,
      marketValue, unrealizedPnl, pnlRatio,
      metrics,
      trend,
      roundHoldingCost
    );
  }
}

export const snapshotService = new SnapshotService();
