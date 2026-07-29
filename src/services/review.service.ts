import { eq, and, desc, count, isNull, gt, ne, isNotNull } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { reviewRecords, reviewHoldings, holdingSnapshots } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { CreateReviewDto, UpdateReviewDto, SavePersonalReviewsDto } from '../types/index.js';

/**
 * 复盘服务 — CRUD + 持股数据上传 + 个人复盘 + AI复盘
 */
export class ReviewService {

  /**
   * 查询复盘记录列表
   */
  async getReviewList(params: {
    page?: number;
    pageSize?: number;
    status?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 20;
    const offset = (page - 1) * pageSize;

    const conditions = [isNull(reviewRecords.deletedAt)];

    if (params.status) {
      conditions.push(eq(reviewRecords.status, params.status as any));
    }

    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(reviewRecords).where(where);
    const total = totalResult[0]?.total || 0;

    const list = await db
      .select()
      .from(reviewRecords)
      .where(where)
      .orderBy(desc(reviewRecords.reviewTime), desc(reviewRecords.createdAt))
      .limit(pageSize)
      .offset(offset);

    return { list, total, page, pageSize };
  }

  /**
   * 获取复盘详情（包含持股明细）
   */
  async getReviewById(id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(reviewRecords)
      .where(and(eq(reviewRecords.id, id), isNull(reviewRecords.deletedAt)))
      .limit(1);

    const review = result[0];
    if (!review) return null;

    const holdings = await db
      .select()
      .from(reviewHoldings)
      .where(eq(reviewHoldings.reviewId, id))
      .orderBy(reviewHoldings.stockCode);

    return { ...review, holdings };
  }

  /**
   * 查询某只股票的上一条复盘记录（排除当前复盘）
   */
  async getPreviousHoldingReview(stockCode: string, excludeReviewId: number) {
    const db = getDb();
    const result = await db
      .select({
        stockName: reviewHoldings.stockName,
        stockCode: reviewHoldings.stockCode,
        note: reviewHoldings.personalNote,
        reviewTitle: reviewRecords.title,
        reviewTime: reviewRecords.reviewTime,
      })
      .from(reviewHoldings)
      .innerJoin(reviewRecords, eq(reviewHoldings.reviewId, reviewRecords.id))
      .where(
        and(
          eq(reviewHoldings.stockCode, stockCode),
          ne(reviewHoldings.reviewId, excludeReviewId),
          isNotNull(reviewHoldings.personalNote),
          ne(reviewHoldings.personalNote, ''),
          isNull(reviewRecords.deletedAt),
        )
      )
      .orderBy(desc(reviewRecords.reviewTime))
      .limit(1);

    return result[0] || null;
  }

  /**
   * 创建复盘记录
   * 通过 batchId 从 holding_snapshots 读取快照数据，写入 review_holdings
   */
  async createReview(data: CreateReviewDto) {
    const db = getDb();
    const reviewTime = data.reviewTime ? new Date(data.reviewTime) : new Date();

    // 校验 batchId 是否有效
    if (!data.batchId) {
      throw new Error('batchId 不能为空，请先上传快照');
    }
    const snapshots = await db
      .select()
      .from(holdingSnapshots)
      .where(eq(holdingSnapshots.batchId, data.batchId));
    if (!snapshots.length) {
      throw new Error(`快照批次 ${data.batchId} 不存在，请重新上传`);
    }

    const insertData: Record<string, any> = {
      uuid: generateUuid(),
      title: data.title,
      batchId: data.batchId,
      reviewTime: reviewTime,
      content: data.content || null,
      note: data.note || null,
      overallFeeling: data.overallFeeling || null,
      positionPercent: data.positionPercent || null,
      status: 'PENDING',
    };

    const result = await db
      .insert(reviewRecords)
      .values(insertData as any)
      .$returningId();

    const reviewId = result[0]?.id;
    logger.info(`复盘记录已创建: id=${reviewId}, title=${data.title}, batchId=${data.batchId}`);

    // 从 holding_snapshots 读取数据写入 review_holdings（只取 quantity > 0 的真实持仓）
    const validSnapshots = snapshots.filter(s => Number(s.quantity) > 0);
    for (const snap of validSnapshots) {
      await db.insert(reviewHoldings).values({
        uuid: generateUuid(),
        reviewId,
        stockCode: snap.stockCode,
        stockName: snap.stockName,
        quantity: snap.quantity,
        costPrice: snap.costPrice,
        latestPrice: snap.latestPrice,
        marketValue: snap.marketValue,
        unrealizedPnl: snap.unrealizedPnl,
        pnlRatio: snap.pnlRatio,
        // 复制上传时的股价趋势快照
        trendType: snap.trendType,
        trendDays: snap.trendDays,
        // 复制上传时的 DK状态快照
        dkStatus: snap.dkStatus,
      } as any);
    }

    logger.info(`复盘持股明细已写入: reviewId=${reviewId}, 共 ${validSnapshots.length} 条`);

    return this.getReviewById(reviewId);
  }

  /**
   * 更新复盘记录
   */
  async updateReview(id: number, data: UpdateReviewDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.title !== undefined) updateData.title = data.title;
    if (data.reviewTime !== undefined) updateData.reviewTime = new Date(data.reviewTime);
    if (data.content !== undefined) updateData.content = data.content;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.overallFeeling !== undefined) updateData.overallFeeling = data.overallFeeling;
    if (data.positionPercent !== undefined) updateData.positionPercent = data.positionPercent;
    if (data.status !== undefined) updateData.status = data.status;

    await db
      .update(reviewRecords)
      .set(updateData)
      .where(and(eq(reviewRecords.id, id), isNull(reviewRecords.deletedAt)));

    logger.info(`复盘记录已更新: id=${id}`);
    return this.getReviewById(id);
  }

  /**
   * 完成个人复盘，保存所有笔记并标记状态为PERSONAL_REVIEWED
   */
  async completePersonalReview(id: number, data: SavePersonalReviewsDto) {
    const db = getDb();
    const review = await this.getReviewById(id);
    if (!review) {
      throw new Error('复盘记录不存在');
    }

    for (const item of data.personalReviews) {
      await db
        .update(reviewHoldings)
        .set({ personalNote: item.personalNote, updatedAt: new Date() })
        .where(eq(reviewHoldings.id, item.holdingId));
    }

    await db
      .update(reviewRecords)
      .set({
        status: 'PERSONAL_REVIEWED',
        updatedAt: new Date(),
      })
      .where(and(eq(reviewRecords.id, id), isNull(reviewRecords.deletedAt)));

    logger.info(`个人复盘已完成: id=${id}`);
    return this.getReviewById(id);
  }

  /**
   * 更新持股明细的个人笔记
   */
  async updateHoldingNote(holdingId: number, personalNote: string) {
    const db = getDb();
    await db
      .update(reviewHoldings)
      .set({ personalNote, updatedAt: new Date() })
      .where(eq(reviewHoldings.id, holdingId));

    const result = await db
      .select()
      .from(reviewHoldings)
      .where(eq(reviewHoldings.id, holdingId))
      .limit(1);

    return result[0];
  }

  /**
   * 删除复盘记录
   */
  async deleteReview(id: number) {
    const db = getDb();

    // 1. 查询该复盘关联的 batchId（用于级联清理快照）
    const [review] = await db
      .select({ batchId: reviewRecords.batchId })
      .from(reviewRecords)
      .where(eq(reviewRecords.id, id))
      .limit(1);

    // 2. 软删除复盘记录
    await db
      .update(reviewRecords)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(eq(reviewRecords.id, id));

    // 3. 级联硬删除关联的持仓快照（holding_snapshots 无 deletedAt，硬删除）
    //    避免图表 getHistoryByStock 查出脏数据
    if (review?.batchId) {
      const snapshotResult = await db
        .delete(holdingSnapshots)
        .where(eq(holdingSnapshots.batchId, review.batchId));
      const deletedCount = snapshotResult.affectedRows || 0;
      logger.info(`删除复盘 id=${id} 级联清理快照: batchId=${review.batchId}, 影响行数=${deletedCount}`);
    }

    logger.info(`复盘记录已删除: id=${id}`);
    return { id, deletedAt: new Date().toISOString() };
  }

  /**
   * 完成AI复盘
   */
  async completeReview(id: number) {
    const db = getDb();
    const review = await this.getReviewById(id);
    if (!review) {
      throw new Error('复盘记录不存在');
    }

    const aiResults = review.holdings?.map(h => ({
      stockCode: h.stockCode,
      stockName: h.stockName,
      analysis: `${h.stockName}(${h.stockCode}) 当前持仓分析：基于成本价和现价对比，${h.pnlRatio && Number(h.pnlRatio) > 0 ? '处于盈利状态' : '处于亏损状态'}。${h.personalNote ? '结合个人复盘笔记：' + h.personalNote : ''}`,
      suggestion: h.pnlRatio && Number(h.pnlRatio) > 5 ? '建议考虑部分止盈，锁定利润' : h.pnlRatio && Number(h.pnlRatio) < -5 ? '建议关注止损位，控制风险' : '建议继续持有观察，关注后续走势',
    })) || [];

    await db
      .update(reviewRecords)
      .set({
        status: 'COMPLETED',
        aiReviewResult: aiResults,
        content: `本次复盘共分析 ${review.holdings?.length || 0} 只股票，已完成个人复盘和AI分析。`,
        updatedAt: new Date(),
      })
      .where(and(eq(reviewRecords.id, id), isNull(reviewRecords.deletedAt)));

    for (let i = 0; i < (review.holdings || []).length; i++) {
      const h = review.holdings![i];
      const ai = aiResults[i];
      if (h.id) {
        await db
          .update(reviewHoldings)
          .set({
            aiAnalysis: ai.analysis,
            aiSuggestion: ai.suggestion,
            updatedAt: new Date(),
          })
          .where(eq(reviewHoldings.id, h.id));
      }
    }

    logger.info(`复盘已完成AI分析: id=${id}`);
    return this.getReviewById(id);
  }

  /**
   * 保存单只持股的个人复盘笔记，并标记状态为 DRAFT
   * 仅在笔记非空时标记为 DRAFT，避免空笔记被误判为已复盘
   * @param holdingId 复盘持股明细 ID
   * @param personalNote 个人复盘笔记
   * @param metrics 风控指标快照（gridTier / warningPrice / withdrawalPrice），从 stock_pool 实时数据固化
   */
  async saveHoldingReview(
    holdingId: number,
    personalNote: string,
    metrics?: { gridTier?: string; warningPrice?: number; withdrawalPrice?: number; dkStatus?: string }
  ) {
    const db = getDb();
    const note = personalNote?.trim() || '';

    // 仅在笔记非空时标记为 DRAFT，避免空笔记被误判为已复盘
    const updateData: Record<string, any> = {
      personalNote: note,
      updatedAt: new Date(),
    };
    if (note) {
      updateData.personalReviewStatus = 'DRAFT';
    }

    // 固化风控指标到 review_holdings（从 stock_pool 实时数据快照）
    if (metrics) {
      if (metrics.gridTier !== undefined) updateData.gridTier = metrics.gridTier;
      if (metrics.warningPrice !== undefined) updateData.warningPrice = metrics.warningPrice?.toString() ?? null;
      if (metrics.withdrawalPrice !== undefined) updateData.withdrawalPrice = metrics.withdrawalPrice?.toString() ?? null;
      // DK状态固化（从 stock_pool 实时数据快照）
      if (metrics.dkStatus !== undefined) updateData.dkStatus = metrics.dkStatus || null;
    }

    await db
      .update(reviewHoldings)
      .set(updateData)
      .where(eq(reviewHoldings.id, holdingId));

    const result = await db
      .select()
      .from(reviewHoldings)
      .where(eq(reviewHoldings.id, holdingId))
      .limit(1);

    if (!result[0]) {
      throw new Error('持股记录不存在');
    }

    logger.info(`持股复盘已保存: holdingId=${holdingId}, status=${note ? 'DRAFT' : 'NULL'}, hasMetrics=${!!metrics}`);
    return result[0];
  }

  /**
   * 批量完成所有持股复盘
   * 校验每只持股的 personalNote 不为空，然后将所有 DRAFT → COMPLETED
   */
  async batchCompleteHoldings(reviewId: number) {
    const db = getDb();
    const review = await this.getReviewById(reviewId);
    if (!review) {
      throw new Error('复盘记录不存在');
    }

    const draftHoldings = (review.holdings || []).filter(
      h => h.personalReviewStatus === 'DRAFT'
    );

    if (draftHoldings.length === 0) {
      throw new Error('没有待完成的持股复盘记录');
    }

    // 校验：检查每只 DRAFT 持股的 personalNote 是否有内容
    const emptyNoteHoldings = draftHoldings.filter(
      h => !h.personalNote || !h.personalNote.trim()
    );
    if (emptyNoteHoldings.length > 0) {
      const names = emptyNoteHoldings.map(h => `${h.stockName}(${h.stockCode})`).join('、');
      throw new Error(`以下股票的复盘笔记为空，请先填写后再提交：${names}`);
    }

    // 批量更新 DRAFT → COMPLETED
    const holdingIds = draftHoldings.map(h => h.id).filter(Boolean) as number[];
    for (const id of holdingIds) {
      await db
        .update(reviewHoldings)
        .set({
          personalReviewStatus: 'COMPLETED',
          updatedAt: new Date(),
        })
        .where(eq(reviewHoldings.id, id));
    }

    // 更新 review_records 状态为 PERSONAL_REVIEWED
    await db
      .update(reviewRecords)
      .set({
        status: 'PERSONAL_REVIEWED',
        updatedAt: new Date(),
      })
      .where(and(eq(reviewRecords.id, reviewId), isNull(reviewRecords.deletedAt)));

    logger.info(`持股复盘批量完成: reviewId=${reviewId}, 共 ${holdingIds.length} 只`);
    return this.getReviewById(reviewId);
  }
}

export const reviewService = new ReviewService();
