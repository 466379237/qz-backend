import { eq, and, desc, sql, gte, lte, inArray, isNull } from 'drizzle-orm';
import { getDb, mysql } from '../config/database.js';
import { holdingSnapshots, stopLossConfigs, trades } from '../db/schema.js';
import { parseMdTable } from '../utils/mdParser.js';
import { logger } from '../utils/logger.js';
import type { HoldingSnapshot, UploadSnapshotResult, SnapshotBatchItem } from '../types/index.js';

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
   * 2. 计算衍生指标
   * 3. 写入 holding_snapshots 表（每次上传生成独立批次，不会覆盖已有数据）
   * 4. 自动检查警戒线/撤离线 → 更新持股状态
   * @param content data.md 文本内容
   * @returns 上传结果
   */
  async uploadSnapshot(content: string, snapshotDateStr?: string): Promise<UploadSnapshotResult> {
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

    for (const row of rows) {
      // 计算衍生指标
      const marketValue = Math.round(row.quantity * row.latestPrice * 100) / 100;
      const totalCost = Math.round(row.quantity * row.costPrice * 100) / 100;
      const unrealizedPnl = Math.round((marketValue - totalCost) * 100) / 100;
      const pnlRatio = totalCost > 0
        ? Math.round(((marketValue - totalCost) / totalCost) * 10000) / 100
        : 0;

      // 纯 INSERT，不覆盖已有数据（每批次独立 batch_id）
      await db
        .insert(holdingSnapshots)
        .values({
          batchId,
          snapshotDate,
          stockCode: row.stockCode,
          stockName: row.stockName,
          quantity: row.quantity,
          latestPrice: row.latestPrice.toString(),
          costPrice: row.costPrice.toString(),
          marketValue: marketValue.toString(),
          totalCost: totalCost.toString(),
          unrealizedPnl: unrealizedPnl.toString(),
          pnlRatio: pnlRatio.toString(),
        });

      // ★ 自动检查警戒线/撤离线 → 更新持股状态
      await this.checkWarningAndUpdateStatus(row.stockCode, pnlRatio);

      insertedCount++;
    }

    logger.info(`快照上传成功: batchId=${batchId}, 共 ${insertedCount} 条记录`);
    return {
      message: `快照上传成功，共导入 ${insertedCount} 条记录`,
      snapshotDate: formatLocalDate(snapshotDate),
      batchId,
      count: insertedCount,
    };
  }

  /**
   * 获取所有上传批次列表（按时间倒序）
   * @param startDate 筛选起始日期 YYYY-MM-DD（可选）
   * @param endDate 筛选结束日期 YYYY-MM-DD（可选）
   */
  async listBatches(startDate?: string, endDate?: string): Promise<SnapshotBatchItem[]> {
    const db = getDb();

    // 构建查询条件
    const conditions: any[] = [];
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
      })
      .from(holdingSnapshots)
      .groupBy(holdingSnapshots.batchId, holdingSnapshots.snapshotDate)
      .orderBy(desc(holdingSnapshots.snapshotDate));

    // 应用过滤条件
    const results = conditions.length > 0
      ? await query.where(and(...conditions))
      : await query;

    return results.map(r => ({
      batchId: r.batchId,
      snapshotDate: r.snapshotDate instanceof Date
        ? formatLocalDate(r.snapshotDate)
        : String(r.snapshotDate),
      stockCount: r.stockCount,
    }));
  }

  /**
   * 获取某批次详情
   * @param batchId 批次 ID
   */
  async getBatchDetail(batchId: string): Promise<HoldingSnapshot[]> {
    const db = getDb();

    const records = await db
      .select()
      .from(holdingSnapshots)
      .where(eq(holdingSnapshots.batchId, batchId))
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
      unrealizedPnl: Number(r.unrealizedPnl),
      pnlRatio: Number(r.pnlRatio),
    }));
  }

  /**
   * 删除某批次所有记录，并清理关联交易记录
   * 1. 删除 holding_snapshots 中该 batchId 的所有快照
   * 2. 对该批次涉及的股票，检查是否还有其他批次快照
   * 3. 如无任何快照剩余，软删除 trades 表中该股票的交易记录
   * @param batchId 批次 ID
   * @returns 删除的记录数
   */
  async deleteBatch(batchId: string): Promise<number> {
    const db = getDb();

    // 1. 先查询该批次涉及的所有股票代码
    const stocksInBatch = await db
      .select({
        stockCode: holdingSnapshots.stockCode,
      })
      .from(holdingSnapshots)
      .where(eq(holdingSnapshots.batchId, batchId))
      .groupBy(holdingSnapshots.stockCode);

    // 2. 删除该批次的快照记录
    const result = await db
      .delete(holdingSnapshots)
      .where(eq(holdingSnapshots.batchId, batchId));

    const deletedCount = result.affectedRows || 0;
    logger.info(`删除快照批次: batchId=${batchId}, 影响行数=${deletedCount}`);

    // 3. 对批次中的每只股票，检查是否还有任何快照记录
    if (stocksInBatch.length > 0) {
      for (const { stockCode } of stocksInBatch) {
        const remaining = await db
          .select({ count: sql<number>`COUNT(*)` })
          .from(holdingSnapshots)
          .where(eq(holdingSnapshots.stockCode, stockCode));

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
                eq(trades.stockCode, stockCode),
                isNull(trades.deletedAt)
              )
            );
          logger.info(`清理关联交易记录: stockCode=${stockCode}, batchId=${batchId}`);
        }
      }
    }

    return deletedCount;
  }

  /**
   * 检查警戒线/撤离线并自动更新持股状态
   * @param stockCode 股票代码
   * @param pnlRatio 当前盈亏率
   */
  private async checkWarningAndUpdateStatus(stockCode: string, pnlRatio: number): Promise<void> {
    const db = getDb();

    // 读取该股票的止损配置（含警戒线/撤离线）
    const configs = await db
      .select({
        warningLine: stopLossConfigs.warningLine,
        withdrawalLine: stopLossConfigs.withdrawalLine,
        holdingStatus: stopLossConfigs.holdingStatus,
      })
      .from(stopLossConfigs)
      .where(
        and(
          eq(stopLossConfigs.stockCode, stockCode),
          sql`${stopLossConfigs.deletedAt} IS NULL`
        )
      )
      .limit(1);

    if (!configs.length) {
      // 没有配置，不自动检查
      return;
    }

    const config = configs[0];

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

    if (newStatus && newStatus !== config.holdingStatus) {
      await db
        .update(stopLossConfigs)
        .set({ holdingStatus: newStatus, updatedAt: new Date() })
        .where(eq(stopLossConfigs.stockCode, stockCode));

      logger.info(`自动更新持股状态: ${stockCode} → ${newStatus} (盈亏率: ${pnlRatio}%)`);
    }
  }

  /**
   * 获取单只股票的历史快照（按日期降序）
   * @param stockCode 股票代码
   */
  async getHistoryByStock(stockCode: string): Promise<HoldingSnapshot[]> {
    const db = getDb();

    const records = await db
      .select()
      .from(holdingSnapshots)
      .where(eq(holdingSnapshots.stockCode, stockCode))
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
      unrealizedPnl: Number(r.unrealizedPnl),
      pnlRatio: Number(r.pnlRatio),
    }));
  }
}

export const snapshotService = new SnapshotService();
