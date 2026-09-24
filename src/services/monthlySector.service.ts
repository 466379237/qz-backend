import { eq, and, inArray, isNull, desc } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { monthlySectorSelections, conceptBoards } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { sectorHeatService } from '../modules/data-fetch/providers/sectorHeat.provider.js';
import { boardMa38ScoreService, SYSTEM_USER_ID } from '../modules/data-analysis/providers/business/boardMa38Score.provider.js';
import type { SaveMonthlySectorSelectionDto } from '../types/index.js';

/** 最少/最多可选投资板块数 */
const MIN_SELECTIONS = 1;
const MAX_SELECTIONS = 5;

/**
 * 投资板块服务 — 用户从概念板块库中多选投资方向（用户级单一选择，不按月隔离）
 */
export class MonthlySectorService {
  /**
   * 查询用户已选投资板块（联查概念名称/板块码）
   */
  async getSelections(userId: number) {
    const db = getDb();
    return db
      .select({
        id: monthlySectorSelections.id,
        uuid: monthlySectorSelections.uuid,
        conceptId: monthlySectorSelections.conceptId,
        conceptName: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
        createdAt: monthlySectorSelections.createdAt,
        updatedAt: monthlySectorSelections.updatedAt,
      })
      .from(monthlySectorSelections)
      .leftJoin(conceptBoards, eq(conceptBoards.id, monthlySectorSelections.conceptId))
      .where(eq(monthlySectorSelections.userId, userId))
      .orderBy(desc(monthlySectorSelections.createdAt));
  }

  /**
   * 保存投资板块选择（替换式：先删后插，事务保证一致性）
   * 校验：conceptIds 去重后 1~5 个、且均属于该用户未删除的概念
   */
  async save(userId: number, data: SaveMonthlySectorSelectionDto) {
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
    // 校验所选概念板块均存在、未删除（板块库为全局基础数据：所有用户共享 SYSTEM_USER_ID 全局库）
    const boards = await db
      .select({ id: conceptBoards.id })
      .from(conceptBoards)
      .where(and(
        eq(conceptBoards.userId, SYSTEM_USER_ID),
        inArray(conceptBoards.id, conceptIds),
        isNull(conceptBoards.deletedAt),
      ));
    if (boards.length !== conceptIds.length) {
      throw new Error('所选概念板块不存在或已被删除');
    }

    // 替换式保存：该用户旧记录全部删除后重新插入
    await db.transaction(async (tx) => {
      await tx
        .delete(monthlySectorSelections)
        .where(eq(monthlySectorSelections.userId, userId));
      await tx.insert(monthlySectorSelections).values(
        conceptIds.map((conceptId) => ({
          uuid: generateUuid(),
          userId,
          conceptId,
        })),
      );
    });

    logger.info(`投资板块已保存: userId=${userId}, count=${conceptIds.length}`);
    return this.getSelections(userId);
  }

  /**
   * 概念板块热度列表：把有效期窗口内的板块热度分（归一化±7，每5个百分点记1分）挂到全局概念板块上
   * 板块库与38评分均为全局基础数据（SYSTEM_USER_ID 全局库，所有用户通用一份）
   * 匹配：BK 码命中 sector_code 优先，名称兜底；未命中 heat 为 null
   * 并回填最近一次38战法评分（score + scores 明细），供综合排序（综合分=热度分+38总分，两者等权同量纲）
   */
  async getSectorHeat(userId: number) {
    const db = getDb();
    // 板块列表读 SYSTEM_USER_ID 全局库（与38评分 conceptId 同源，保证 scoreMap.get(row.id) 能命中）
    const concepts = await db
      .select({
        id: conceptBoards.id,
        name: conceptBoards.name,
        boardCode: conceptBoards.boardCode,
      })
      .from(conceptBoards)
      .where(and(eq(conceptBoards.userId, SYSTEM_USER_ID), isNull(conceptBoards.deletedAt)))
      .orderBy(desc(conceptBoards.createdAt));
    const heatMap = await sectorHeatService.attachHeat(concepts);
    const scoreMap = await boardMa38ScoreService.getLatestByConceptIds(userId);
    return concepts.map((row) => {
      const score = scoreMap.get(row.id) ?? null;
      const heat = heatMap[row.id] ?? null;
      return {
        conceptId: row.id,
        name: row.name,
        boardCode: row.boardCode ?? null,
        heat: heat ? heat.score : null,
        /** 热度对应最近打分日（有效期窗口内 MAX(trade_date)） */
        heatTradeDate: heat ? heat.lastTradeDate : null,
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
