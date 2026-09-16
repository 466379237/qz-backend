import { eq, and, inArray, isNull, desc } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { monthlySectorSelections, conceptBoards } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { sectorHeatService } from '../modules/data-fetch/providers/sectorHeat.provider.js';
import { boardMa38ScoreService } from '../modules/data-analysis/providers/business/boardMa38Score.provider.js';
import type { SaveMonthlySectorSelectionDto } from '../types/index.js';

/** 每月最少/最多可选板块数 */
const MIN_SELECTIONS = 1;
const MAX_SELECTIONS = 5;

/**
 * 本月投资板块服务 — 用户按月从概念板块库中多选投资方向
 */
export class MonthlySectorService {
  /**
   * 查询某年月的已选板块（联查概念名称/板块码）
   */
  async getByMonth(userId: number, year: number, month: number) {
    const db = getDb();
    return db
      .select({
        id: monthlySectorSelections.id,
        uuid: monthlySectorSelections.uuid,
        year: monthlySectorSelections.year,
        month: monthlySectorSelections.month,
        conceptId: monthlySectorSelections.conceptId,
        conceptName: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        createdAt: monthlySectorSelections.createdAt,
        updatedAt: monthlySectorSelections.updatedAt,
      })
      .from(monthlySectorSelections)
      .leftJoin(conceptBoards, eq(conceptBoards.id, monthlySectorSelections.conceptId))
      .where(and(
        eq(monthlySectorSelections.userId, userId),
        eq(monthlySectorSelections.year, year),
        eq(monthlySectorSelections.month, month),
      ))
      .orderBy(desc(monthlySectorSelections.createdAt));
  }

  /**
   * 保存某年月的板块选择（替换式：先删后插，事务保证一致性）
   * 校验：年月合法、conceptIds 去重后 1~5 个、且均属于该用户未删除的概念
   */
  async save(userId: number, data: SaveMonthlySectorSelectionDto) {
    const year = Number(data.year);
    const month = Number(data.month);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new Error('年份不合法');
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new Error('月份不合法');
    }

    // 去重并过滤非法 id
    const conceptIds = [
      ...new Set((data.conceptIds || []).map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0)),
    ];
    if (conceptIds.length < MIN_SELECTIONS) {
      throw new Error(`请至少选择 ${MIN_SELECTIONS} 个投资板块`);
    }
    if (conceptIds.length > MAX_SELECTIONS) {
      throw new Error(`最多只能选择 ${MAX_SELECTIONS} 个投资板块`);
    }

    const db = getDb();
    // 校验所选概念板块均存在、属于该用户且未删除
    const boards = await db
      .select({ id: conceptBoards.id })
      .from(conceptBoards)
      .where(and(
        eq(conceptBoards.userId, userId),
        inArray(conceptBoards.id, conceptIds),
        isNull(conceptBoards.deletedAt),
      ));
    if (boards.length !== conceptIds.length) {
      throw new Error('所选概念板块不存在或已被删除');
    }

    // 替换式保存：同月旧记录删除后重新插入
    await db.transaction(async (tx) => {
      await tx
        .delete(monthlySectorSelections)
        .where(and(
          eq(monthlySectorSelections.userId, userId),
          eq(monthlySectorSelections.year, year),
          eq(monthlySectorSelections.month, month),
        ));
      await tx.insert(monthlySectorSelections).values(
        conceptIds.map((conceptId) => ({
          uuid: generateUuid(),
          userId,
          year,
          month,
          conceptId,
        })),
      );
    });

    logger.info(`本月投资板块已保存: userId=${userId}, year=${year}, month=${month}, count=${conceptIds.length}`);
    return this.getByMonth(userId, year, month);
  }

  /**
   * 概念板块热度列表：把有效期窗口内的板块热度积分挂到用户概念板块上
   * 匹配：BK 码命中 sector_code 优先，名称兜底；未命中 heat 为 null
   * 并回填最近一次38战法评分（score + scores 明细），供综合排序
   */
  async getSectorHeat(userId: number) {
    const db = getDb();
    const concepts = await db
      .select({
        id: conceptBoards.id,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
      })
      .from(conceptBoards)
      .where(and(eq(conceptBoards.userId, userId), isNull(conceptBoards.deletedAt)))
      .orderBy(desc(conceptBoards.createdAt));
    const heatMap = await sectorHeatService.attachHeat(concepts);
    const scoreMap = await boardMa38ScoreService.getLatestByConceptIds(userId);
    return concepts.map((row) => {
      const score = scoreMap.get(row.id) ?? null;
      return {
        conceptId: row.id,
        name: row.name,
        boardCode: row.boardCode ?? null,
        heat: heatMap[row.id] ?? null,
        score: score ? score.totalScore : null,
        scores: score
          ? {
              goldenCross: score.goldenCross,
              trend: score.trend,
              trendScope: score.trendScope,
              newHighLow: score.newHighLow,
              highLow: score.highLow,
            }
          : null,
        scoreTradeDate: score?.tradeDate ?? null,
      };
    });
  }
}

export const monthlySectorService = new MonthlySectorService();
