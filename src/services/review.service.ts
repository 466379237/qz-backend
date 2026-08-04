import { eq, and, desc, count, isNull, gt, ne, isNotNull } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { reviewRecords, reviewHoldings, holdingSnapshots, aiModes } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { aiModeService } from './aiMode.service.js';
import { aiModelService } from './aiModel.service.js';
import type { CreateReviewDto, UpdateReviewDto, SavePersonalReviewsDto } from '../types/index.js';

/** AI 复盘使用的 AI 模式名称（按名称查找，避免硬编码 id） */
const AI_REVIEW_MODE_NAME = '持仓智能分析（妙想金融）';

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
   * 查询某只股票的全部历史复盘记录列表（排除当前复盘，按复盘时间倒序）
   * 供个人复盘页「上一条记录」的时间下拉切换使用
   */
  async getPreviousHoldingReviewList(stockCode: string, excludeReviewId: number) {
    const db = getDb();
    const result = await db
      .select({
        reviewId: reviewHoldings.reviewId,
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
      .orderBy(desc(reviewRecords.reviewTime));

    return result;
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
        // 复制上传时的 BOLL指标快照
        bollStatus: snap.bollStatus,
      } as any);
    }

    logger.info(`复盘持股明细已写入: reviewId=${reviewId}, 共 ${validSnapshots.length} 条`);

    // 同步执行 AI 复盘（大模型），失败不阻断创建；aiStatus 标记结果供前端提示
    let aiStatus: 'success' | 'failed' = 'failed';
    try {
      await this.runAiAnalysis(reviewId);
      aiStatus = 'success';
    } catch (error: any) {
      logger.warn(`创建复盘后AI分析失败(不阻断): reviewId=${reviewId}, error=${error.message}`);
    }

    const detail = await this.getReviewById(reviewId);
    return { ...detail, aiStatus };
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
   * 执行 AI 复盘（调用大模型「持仓智能分析（妙想金融）」AI 模式）
   * 仅写入 AI 结果（aiReviewResult + 每股 aiAnalysis/aiSuggestion），不改变复盘状态
   * @param reviewId 复盘记录 ID
   * @returns AI 解析结果 JSON
   */
  private async runAiAnalysis(reviewId: number) {
    const db = getDb();
    const review = await this.getReviewById(reviewId);
    if (!review) {
      throw new Error('复盘记录不存在');
    }

    // 1. 按模式名查找 AI 模式（不硬编码 id），未找到给出明确提示
    const [mode] = await db
      .select()
      .from(aiModes)
      .where(and(eq(aiModes.modeName, AI_REVIEW_MODE_NAME), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!mode) {
      throw new Error(`未找到「${AI_REVIEW_MODE_NAME}」AI模式，请先在AI模式页配置`);
    }

    // 2. 获取默认启用的大模型
    const model = await aiModelService.getDefaultEnabled();
    if (!model) {
      throw new Error('未配置可用的AI模型，请先在AI模型页配置');
    }

    // 3. 组装持仓数据输入（与 AI 模式输入格式对齐：代码 | 名称 | 数量 | 成本价 | 现价）
    const input = (review.holdings || [])
      .map(h => `${h.stockCode} | ${h.stockName} | ${h.quantity} | ${h.costPrice} | ${h.latestPrice}`)
      .join('\n');

    // 4. 调用大模型 AI 模式（LLM 调用耗时可长达 60s+，createReview 同步等待）
    const result = await aiModeService.run(mode.id, { modelId: model.id, input });
    if (result.parseStatus !== 'success' || !result.parseResult) {
      throw new Error('AI分析结果解析失败，请重试');
    }
    const parseResult = result.parseResult;

    // 5. 落库：AI 复盘总览 JSON
    // 使用 Record<string, any> 绕开 drizzle 0.38 的表字段类型推断局限（项目既有约定，同 saveHoldingReview）
    const aiUpdateData: Record<string, any> = {
      aiReviewResult: parseResult,
      updatedAt: new Date(),
    };
    await db
      .update(reviewRecords)
      .set(aiUpdateData)
      .where(and(eq(reviewRecords.id, reviewId), isNull(reviewRecords.deletedAt)));

    // 6. 逐股映射：assessment → aiAnalysis，advice → aiSuggestion（按 code 匹配，未匹配保留 NULL）
    const stockList: any[] = parseResult.stocks || [];
    for (const h of review.holdings || []) {
      if (!h.id) continue;
      const matched = stockList.find(s => String(s.code) === String(h.stockCode));
      if (!matched) continue;
      const holdingUpdateData: Record<string, any> = {
        aiAnalysis: matched.assessment ?? null,
        aiSuggestion: matched.advice ?? null,
        updatedAt: new Date(),
      };
      await db
        .update(reviewHoldings)
        .set(holdingUpdateData)
        .where(eq(reviewHoldings.id, h.id));
    }

    logger.info(`AI复盘完成: reviewId=${reviewId}, 逐股映射 ${(review.holdings || []).length} 条`);
    return parseResult;
  }

  /**
   * 重新生成/重试 AI 复盘
   * 仅重写 AI 数据，不改变复盘状态、不覆盖 content
   */
  async completeReview(id: number) {
    await this.runAiAnalysis(id);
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
    metrics?: { gridTier?: string; warningPrice?: number; withdrawalPrice?: number; dkStatus?: string; bollStatus?: string }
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
      // BOLL指标固化（从 stock_pool 实时数据快照）
      if (metrics.bollStatus !== undefined) updateData.bollStatus = metrics.bollStatus || null;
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

    // 更新 review_records 状态为 COMPLETED（AI 复盘已在创建时先行完成，个人复盘完成后全流程结束）
    await db
      .update(reviewRecords)
      .set({
        status: 'COMPLETED',
        updatedAt: new Date(),
      })
      .where(and(eq(reviewRecords.id, reviewId), isNull(reviewRecords.deletedAt)));

    logger.info(`持股复盘批量完成: reviewId=${reviewId}, 共 ${holdingIds.length} 只`);
    return this.getReviewById(reviewId);
  }
}

export const reviewService = new ReviewService();
