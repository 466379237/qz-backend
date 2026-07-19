import { eq, and, desc, isNull, sql } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { tradingRounds, trades } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { TradingRound, RoundDetail } from '../types/index.js';

/**
 * 交易轮次服务
 * 管理每只股票的交易轮次：买入时创建/关联轮次，持仓清零时结束轮次
 */
export class TradingRoundService {
  /**
   * 获取或创建活跃轮次
   * 买入时调用：如果有活跃轮次则返回，否则创建新轮次
   * @param stockCode 股票代码
   * @param stockName 股票名称
   * @param openDate 开仓时间
   */
  async getOrCreateActiveRound(stockCode: string, stockName: string, openDate: Date): Promise<TradingRound> {
    const db = getDb();
    
    // 查询当前活跃轮次
    const activeRound = await db
      .select()
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.stockCode, stockCode),
          eq(tradingRounds.status, 'ACTIVE'),
          isNull(tradingRounds.deletedAt)
        )
      )
      .limit(1);
    
    if (activeRound.length > 0) {
      // 已有活跃轮次，直接返回
      return this.formatRound(activeRound[0]);
    }
    
    // 无活跃轮次，查询当前最大轮次号
    const maxRoundResult = await db
      .select({ maxRound: sql<number>`MAX(${tradingRounds.roundNumber})` })
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.stockCode, stockCode),
          isNull(tradingRounds.deletedAt)
        )
      );
    
    const nextRoundNumber = (maxRoundResult[0]?.maxRound || 0) + 1;
    
    // 创建新轮次
    const result = await db
      .insert(tradingRounds)
      .values({
        uuid: generateUuid(),
        stockCode,
        stockName,
        roundNumber: nextRoundNumber,
        status: 'ACTIVE',
        openDate,
      })
      .$returningId();
    
    const newRoundId = result[0]?.id;
    logger.info(`创建新交易轮次: id=${newRoundId}, ${stockCode} ${stockName} 第${nextRoundNumber}轮`);
    
    // 返回新创建的轮次
    const newRound = await db
      .select()
      .from(tradingRounds)
      .where(eq(tradingRounds.id, newRoundId))
      .limit(1);
    
    return this.formatRound(newRound[0]);
  }
  
  /**
   * 结束轮次
   * 持仓清零时调用：记录平仓时间和总盈亏
   * @param stockCode 股票代码
   * @param closeDate 平仓时间
   * @param totalProfit 总盈亏
   */
  async closeRound(stockCode: string, closeDate: Date, totalProfit: number): Promise<void> {
    const db = getDb();
    
    // 查询当前活跃轮次
    const activeRound = await db
      .select()
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.stockCode, stockCode),
          eq(tradingRounds.status, 'ACTIVE'),
          isNull(tradingRounds.deletedAt)
        )
      )
      .limit(1);
    
    if (activeRound.length === 0) {
      logger.warn(`未找到活跃轮次，无法结束: ${stockCode}`);
      return;
    }
    
    const roundId = activeRound[0].id;
    
    // 更新轮次状态为已结束
    await db
      .update(tradingRounds)
      .set({
        status: 'CLOSED',
        closeDate,
        totalProfit: totalProfit.toString(),
        updatedAt: new Date(),
      })
      .where(eq(tradingRounds.id, roundId));
    
    logger.info(`结束交易轮次: id=${roundId}, ${stockCode}, 盈亏=${totalProfit}`);
  }
  
  /**
   * 获取轮次历史列表
   * @param stockCode 股票代码
   */
  async getRoundHistory(stockCode: string): Promise<TradingRound[]> {
    const db = getDb();
    
    const rounds = await db
      .select()
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.stockCode, stockCode),
          isNull(tradingRounds.deletedAt)
        )
      )
      .orderBy(desc(tradingRounds.roundNumber));
    
    return rounds.map(r => this.formatRound(r));
  }
  
  /**
   * 获取轮次详情（含关联交易）
   * @param roundId 轮次ID
   */
  async getRoundDetail(roundId: number): Promise<RoundDetail | null> {
    const db = getDb();
    
    // 查询轮次信息
    const roundResult = await db
      .select()
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.id, roundId),
          isNull(tradingRounds.deletedAt)
        )
      )
      .limit(1);
    
    if (roundResult.length === 0) {
      return null;
    }
    
    const round = roundResult[0];
    
    // 查询该轮次的所有交易
    const roundTrades = await db
      .select()
      .from(trades)
      .where(
        and(
          eq(trades.roundId, roundId),
          isNull(trades.deletedAt)
        )
      )
      .orderBy(trades.tradeTime);
    
    return {
      ...this.formatRound(round),
      trades: roundTrades.map(t => ({
        id: t.id,
        smsRecordId: t.smsRecordId,
        stockCode: t.stockCode,
        stockName: t.stockName,
        direction: t.tradeType as 'BUY' | 'SELL',
        quantity: t.quantity,
        price: parseFloat(t.price),
        amount: parseFloat(t.amount),
        tradeDate: t.tradeTime.toISOString(),
        source: t.source,
        relatedSignalId: t.relatedSignalId,
        parseConfidence: t.parseConfidence ? parseFloat(t.parseConfidence) : null,
        parseStatus: t.parseStatus as 'SUCCESS' | 'FAILED' | 'MANUAL',
        manualCorrected: t.manualCorrected,
        note: t.note,
        reason: t.reason,
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
      })),
    };
  }
  
  /**
   * 格式化轮次数据
   */
  private formatRound(round: any): TradingRound {
    return {
      uuid: round.uuid,
      id: round.id,
      stockCode: round.stockCode,
      stockName: round.stockName,
      roundNumber: round.roundNumber,
      status: round.status,
      openDate: round.openDate.toISOString(),
      closeDate: round.closeDate?.toISOString(),
      totalProfit: round.totalProfit ? parseFloat(round.totalProfit) : undefined,
      createdAt: round.createdAt.toISOString(),
      updatedAt: round.updatedAt.toISOString(),
    };
  }
}

export const tradingRoundService = new TradingRoundService();
