import { eq, and, desc, sql, gte, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { holdingSnapshots, stopLossConfigs, stockPool } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { AssessmentResult, SaveAssessmentDto } from '../types/index.js';

/**
 * 评估计算服务 — AI评估/个人评估的保存、查询、状态映射
 */
export class AssessmentService {

  /** AI 评估权重 */
  private readonly AI_WEIGHT = 0.6;
  /** 个人评估权重 */
  private readonly PERSONAL_WEIGHT = 0.4;

  /**
   * 将加权平均分映射为持股状态
   */
  scoreToStatus(score: number): string {
    if (score >= 9) return '持有';
    if (score >= 7) return '稳定';
    if (score >= 5) return '试探';
    if (score >= 3) return '紧急';
    return '撤离';
  }

  /**
   * 计算加权平均分
   */
  calcWeightedScore(aiScore?: number, personalScore?: number): number | null {
    const ai = aiScore ?? 0;
    const personal = personalScore ?? 0;
    if (ai === 0 && personal === 0) return null;
    const total = ai * this.AI_WEIGHT + personal * this.PERSONAL_WEIGHT;
    return Math.round(total * 10) / 10;
  }

  /**
   * 保存当天评估（AI + 个人）
   * 查找当天快照行，有则更新、无则创建
   */
  async saveAssessment(dto: SaveAssessmentDto, snapshotDateStr?: string): Promise<AssessmentResult> {
    const db = getDb();
    const today = snapshotDateStr || new Date().toISOString().slice(0, 10);
    const snapshotDate = new Date(`${today}T15:00:00`);

    const weightedScore = this.calcWeightedScore(dto.aiScore, dto.personalScore);
    const assessedStatus = weightedScore !== null ? this.scoreToStatus(weightedScore) : undefined;

    // 查找今天是否有快照行（snapshot_date 改为 DATETIME 后，使用日期范围匹配）
    const todayStart = new Date(`${today}T00:00:00`);
    const todayEnd = new Date(`${today}T23:59:59`);
    const existing = await db
      .select()
      .from(holdingSnapshots)
      .where(
        and(
          gte(holdingSnapshots.snapshotDate, todayStart),
          lte(holdingSnapshots.snapshotDate, todayEnd),
          eq(holdingSnapshots.stockCode, dto.stockCode)
        )
      )
      .limit(1);

    const updateData: any = {
      aiScore: dto.aiScore?.toString() ?? null,
      aiSuggestion: dto.aiSuggestion ?? null,
      aiReason: dto.aiReason ?? null,
      personalScore: dto.personalScore?.toString() ?? null,
      personalSuggestion: dto.personalSuggestion ?? null,
      personalReason: dto.personalReason ?? null,
      weightedScore: weightedScore?.toString() ?? null,
      assessedStatus: assessedStatus ?? null,
    };

    if (existing.length > 0) {
      await db
        .update(holdingSnapshots)
        .set(updateData)
        .where(eq(holdingSnapshots.id, existing[0].id));
    } else {
      // 无快照行，创建新行（仅有评估数据）
      await db
        .insert(holdingSnapshots)
        .values({
          snapshotDate,
          stockCode: dto.stockCode,
          stockName: dto.stockName || dto.stockCode,
          quantity: 0,
          latestPrice: '0',
          costPrice: '0',
          marketValue: '0',
          totalCost: '0',
          unrealizedPnl: '0',
          pnlRatio: '0',
          ...updateData,
        });
    }

    // 同步更新 stop_loss_configs 的持股状态
    if (assessedStatus) {
      const configs = await db
        .select()
        .from(stopLossConfigs)
        .where(
          and(
            eq(stopLossConfigs.stockCode, dto.stockCode),
            sql`${stopLossConfigs.deletedAt} IS NULL`
          )
        )
        .limit(1);

      if (configs.length > 0) {
        await db
          .update(stopLossConfigs)
          .set({ holdingStatus: assessedStatus, updatedAt: new Date() })
          .where(eq(stopLossConfigs.id, configs[0].id));
      } else {
        await db
          .insert(stopLossConfigs)
          .values({
            stockCode: dto.stockCode,
            holdingStatus: assessedStatus,
            isActive: true,
          });
      }

      // 同步更新 stock_pool 的持股状态
      const poolRecord = await db
        .select()
        .from(stockPool)
        .where(and(eq(stockPool.stockCode, dto.stockCode), sql`${stockPool.deletedAt} IS NULL`))
        .limit(1);

      if (poolRecord.length > 0) {
        let dangerLevel = 'safe';
        if (assessedStatus === '撤离') dangerLevel = 'danger';
        else if (assessedStatus === '紧急') dangerLevel = 'warning';
        await db
          .update(stockPool)
          .set({ stockStatus: assessedStatus, dangerLevel, updatedAt: new Date() })
          .where(eq(stockPool.id, poolRecord[0].id));
      }
    }

    logger.info(`评估保存成功: ${dto.stockCode}, 加权分=${weightedScore}, 状态=${assessedStatus}`);
    const isToday = !snapshotDateStr || snapshotDateStr === new Date().toISOString().slice(0, 10);
    return this.buildResult(today, dto, weightedScore, assessedStatus, isToday);
  }

  /**
   * 获取某只股票的最新评估数据
   * 优先返回有评估数据的行；无评估数据时返回最新快照行
   */
  async getAssessment(stockCode: string): Promise<AssessmentResult> {
    const db = getDb();
    const today = new Date().toISOString().slice(0, 10);

    // 1. 优先查找最新的有评估数据的行
    const [assessed] = await db
      .select()
      .from(holdingSnapshots)
      .where(
        and(
          eq(holdingSnapshots.stockCode, stockCode),
          sql`(${holdingSnapshots.aiScore} IS NOT NULL OR ${holdingSnapshots.personalScore} IS NOT NULL)`
        )
      )
      .orderBy(desc(holdingSnapshots.snapshotDate))
      .limit(1);

    if (assessed) {
      return this.rowToResult(assessed, today);
    }

    // 2. 无评估数据，取最新快照行
    const [row] = await db
      .select()
      .from(holdingSnapshots)
      .where(eq(holdingSnapshots.stockCode, stockCode))
      .orderBy(desc(holdingSnapshots.snapshotDate))
      .limit(1);

    if (!row) {
      return {
        hasAssessment: false,
        isToday: false,
        snapshotDate: '',
      };
    }

    return {
      hasAssessment: false,
      isToday: this.isSameDay(row.snapshotDate, today),
      snapshotDate: this.formatDate(row.snapshotDate),
      aiScore: undefined,
      aiSuggestion: undefined,
      aiReason: undefined,
      personalScore: undefined,
      personalSuggestion: undefined,
      personalReason: undefined,
      weightedScore: undefined,
      assessedStatus: undefined,
    };
  }

  /** 将快照行转为评估结果 */
  private rowToResult(row: typeof holdingSnapshots.$inferSelect, today: string): AssessmentResult {
    return {
      hasAssessment: true,
      isToday: this.isSameDay(row.snapshotDate, today),
      snapshotDate: this.formatDate(row.snapshotDate),
      aiScore: row.aiScore ? Number(row.aiScore) : undefined,
      aiSuggestion: row.aiSuggestion ?? undefined,
      aiReason: row.aiReason ?? undefined,
      personalScore: row.personalScore ? Number(row.personalScore) : undefined,
      personalSuggestion: row.personalSuggestion ?? undefined,
      personalReason: row.personalReason ?? undefined,
      weightedScore: row.weightedScore ? Number(row.weightedScore) : undefined,
      assessedStatus: row.assessedStatus ?? undefined,
    };
  }

  /** 判断 DATETIME 是否为今天 */
  private isSameDay(date: Date | string, today: string): boolean {
    const d = date instanceof Date ? date : new Date(date);
    return d.toISOString().slice(0, 10) === today;
  }

  /** 格式化 DATETIME 为 YYYY-MM-DD */
  private formatDate(date: Date | string): string {
    const d = date instanceof Date ? date : new Date(date);
    return d.toISOString().slice(0, 10);
  }

  /**
   * 批量 AI 评估 — 解析文本并按股票代码+当天日期写入
   */
  async batchAiAssessment(content: string, snapshotDateStr?: string): Promise<{ count: number }> {
    const lines = content.trim().split('\n').filter(Boolean);
    let count = 0;

    for (const line of lines) {
      const parts = line.split('|').map(s => s.trim());
      // 新格式：证券代码 | 证券名称 | 建议 | 理由 | 评分（5列）
      // 兼容旧格式：证券代码 | 建议 | 理由 | 评分（4列）
      const isNewFormat = parts.length >= 5;

      const stockCode = parts[0];
      const suggestion = isNewFormat ? parts[2] : parts[1];
      const reason = isNewFormat ? parts[3] : parts[2];
      const score = parseFloat(isNewFormat ? parts[4] : parts[3]);
      const stockName = isNewFormat ? parts[1] : undefined;

      if (!stockCode || isNaN(score)) continue;

      await this.saveAssessment({
        stockCode,
        stockName,
        aiScore: score,
        aiSuggestion: suggestion,
        aiReason: reason,
      }, snapshotDateStr);
      count++;
    }

    return { count };
  }

  private buildResult(
    snapshotDate: string,
    dto: SaveAssessmentDto,
    weightedScore: number | null,
    assessedStatus: string | undefined,
    isToday: boolean = true,
  ): AssessmentResult {
    return {
      hasAssessment: true,
      isToday,
      snapshotDate,
      aiScore: dto.aiScore,
      aiSuggestion: dto.aiSuggestion,
      aiReason: dto.aiReason,
      personalScore: dto.personalScore,
      personalSuggestion: dto.personalSuggestion,
      personalReason: dto.personalReason,
      weightedScore: weightedScore ?? undefined,
      assessedStatus,
    };
  }
}

export const assessmentService = new AssessmentService();
