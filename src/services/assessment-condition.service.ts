import { eq, and } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { stockAssessmentConditions } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { AssessmentConditionItem } from '../types/index.js';

/**
 * 股票评估条件服务 — 管理每只股票的手动条件判断
 */
export class AssessmentConditionService {

  /**
   * 获取某只股票的所有评估条件，按符合/不符合分组
   */
  async getConditions(userId: number, stockCode: string): Promise<{
    met: { conditionValue: string }[]
    unmatched: { conditionValue: string }[]
  }> {
    const db = getDb();
    const rows = await db
      .select()
      .from(stockAssessmentConditions)
      .where(and(eq(stockAssessmentConditions.userId, userId), eq(stockAssessmentConditions.stockCode, stockCode)))
      .orderBy(stockAssessmentConditions.id);

    const met = rows
      .filter(r => r.isMet)
      .map(r => ({ conditionValue: r.conditionValue }));
    const unmatched = rows
      .filter(r => !r.isMet)
      .map(r => ({ conditionValue: r.conditionValue }));

    return { met, unmatched };
  }

  /**
   * 保存某只股票的评估条件（全量替换：先删后插）
   */
  async saveConditions(
    userId: number,
    stockCode: string,
    conditions: AssessmentConditionItem[]
  ): Promise<void> {
    const db = getDb();

    await db
      .delete(stockAssessmentConditions)
      .where(and(eq(stockAssessmentConditions.userId, userId), eq(stockAssessmentConditions.stockCode, stockCode)));

    if (conditions.length > 0) {
      await db.insert(stockAssessmentConditions).values(
        conditions.map(c => ({
          uuid: generateUuid(),
          userId,
          stockCode,
          conditionValue: c.conditionValue,
          isMet: c.isMet,
        }))
      );
    }

    logger.info(`评估条件保存成功: ${stockCode}, 共 ${conditions.length} 条`);
  }
}

export const assessmentConditionService = new AssessmentConditionService();
