import { eq, and, desc, isNull, sql, between } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { tradingRounds, trades, reviewHoldings, reviewRecords } from '../db/schema.js';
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
   */
  async getOrCreateActiveRound(
    userId: number,
    stockCode: string,
    stockName: string,
    openDate: Date,
    stockSource?: string,
    strategyId?: number,
  ): Promise<TradingRound> {
    const db = getDb();

    const activeRound = await db
      .select()
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.userId, userId),
          eq(tradingRounds.stockCode, stockCode),
          eq(tradingRounds.status, 'ACTIVE'),
          isNull(tradingRounds.deletedAt)
        )
      )
      .limit(1);

    if (activeRound.length > 0) {
      const round = this.formatRound(activeRound[0]);
      if (!round.stockSource && stockSource) {
        await db
          .update(tradingRounds)
          .set({ stockSource, updatedAt: new Date() })
          .where(and(eq(tradingRounds.id, round.id), eq(tradingRounds.userId, userId)));
        round.stockSource = stockSource;
      }
      // 归因战法：已有轮次仅在 strategy_id 为空时补充写入（不覆盖非空值）
      if (!round.strategyId && strategyId) {
        await db
          .update(tradingRounds)
          .set({ strategyId, updatedAt: new Date() })
          .where(and(eq(tradingRounds.id, round.id), eq(tradingRounds.userId, userId)));
        round.strategyId = strategyId;
      }
      return round;
    }

    const maxRoundResult = await db
      .select({ maxRound: sql<number>`MAX(${tradingRounds.roundNumber})` })
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.userId, userId),
          eq(tradingRounds.stockCode, stockCode),
          isNull(tradingRounds.deletedAt)
        )
      );

    const nextRoundNumber = (maxRoundResult[0]?.maxRound || 0) + 1;

    const result = await db
      .insert(tradingRounds)
      .values({
        uuid: generateUuid(),
        userId,
        stockCode,
        stockName,
        stockSource: stockSource || null,
        roundNumber: nextRoundNumber,
        status: 'ACTIVE',
        openDate,
        strategyId: strategyId ?? null,
      })
      .$returningId();
    
    const newRoundId = result[0]?.id;
    logger.info(`创建新交易轮次: id=${newRoundId}, ${stockCode} ${stockName} 第${nextRoundNumber}轮`);
    
    const newRound = await db
      .select()
      .from(tradingRounds)
      .where(and(eq(tradingRounds.id, newRoundId), eq(tradingRounds.userId, userId)))
      .limit(1);
    
    return this.formatRound(newRound[0]);
  }
  
  /**
   * 结束轮次
   * 持仓清零时调用：记录平仓时间和总盈亏
   */
  async closeRound(userId: number, stockCode: string, closeDate: Date, totalProfit: number): Promise<void> {
    const db = getDb();
    
    const activeRound = await db
      .select()
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.userId, userId),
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
    
    await db
      .update(tradingRounds)
      .set({
        status: 'CLOSED',
        closeDate,
        totalProfit: totalProfit.toString(),
        updatedAt: new Date(),
      })
      .where(and(eq(tradingRounds.id, roundId), eq(tradingRounds.userId, userId)));
    
    logger.info(`结束交易轮次: id=${roundId}, ${stockCode}, 盈亏=${totalProfit}`);
  }
  
  /**
   * 获取轮次历史列表
   */
  async getRoundHistory(userId: number, stockCode: string): Promise<TradingRound[]> {
    const db = getDb();
    
    const rounds = await db
      .select()
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.userId, userId),
          eq(tradingRounds.stockCode, stockCode),
          isNull(tradingRounds.deletedAt)
        )
      )
      .orderBy(desc(tradingRounds.roundNumber));
    
    return rounds.map(r => this.formatRound(r));
  }
  
  /**
   * 获取轮次详情（含关联交易）
   */
  async getRoundDetail(userId: number, roundId: number): Promise<RoundDetail | null> {
    const db = getDb();
    
    const roundResult = await db
      .select()
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.id, roundId),
          eq(tradingRounds.userId, userId),
          isNull(tradingRounds.deletedAt)
        )
      )
      .limit(1);
    
    if (roundResult.length === 0) {
      return null;
    }
    
    const round = roundResult[0];
    
    const roundTrades = await db
      .select()
      .from(trades)
      .where(
        and(
          eq(trades.userId, userId),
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
      reviewHoldings: await this.getRoundReviewHoldings(userId, round),
    };
  }

  /**
   * 获取轮次期间该股票的复盘持股记录
   */
  private async getRoundReviewHoldings(userId: number, round: any): Promise<RoundDetail['reviewHoldings']> {
    const db = getDb();
    const endTime = round.closeDate ? new Date(round.closeDate) : new Date();

    const holdingsResult = await db
      .select({
        reviewTime: reviewRecords.reviewTime,
        reviewTitle: reviewRecords.title,
        quantity: reviewHoldings.quantity,
        costPrice: reviewHoldings.costPrice,
        latestPrice: reviewHoldings.latestPrice,
        marketValue: reviewHoldings.marketValue,
        unrealizedPnl: reviewHoldings.unrealizedPnl,
        pnlRatio: reviewHoldings.pnlRatio,
        personalNote: reviewHoldings.personalNote,
        aiAnalysis: reviewHoldings.aiAnalysis,
        aiSuggestion: reviewHoldings.aiSuggestion,
      })
      .from(reviewHoldings)
      .innerJoin(reviewRecords, eq(reviewHoldings.reviewId, reviewRecords.id))
      .where(
        and(
          eq(reviewRecords.userId, userId),
          eq(reviewHoldings.stockCode, round.stockCode),
          between(reviewRecords.reviewTime, round.openDate, endTime),
          isNull(reviewRecords.deletedAt)
        )
      )
      .orderBy(desc(reviewRecords.reviewTime));

    return holdingsResult.map(h => ({
      reviewTime: h.reviewTime.toISOString(),
      reviewTitle: h.reviewTitle,
      quantity: h.quantity,
      costPrice: h.costPrice != null ? parseFloat(h.costPrice as any) : null,
      latestPrice: h.latestPrice != null ? parseFloat(h.latestPrice as any) : null,
      marketValue: h.marketValue != null ? parseFloat(h.marketValue as any) : null,
      unrealizedPnl: h.unrealizedPnl != null ? parseFloat(h.unrealizedPnl as any) : null,
      pnlRatio: h.pnlRatio != null ? parseFloat(h.pnlRatio as any) : null,
      personalNote: h.personalNote,
      aiAnalysis: h.aiAnalysis,
      aiSuggestion: h.aiSuggestion,
    }));
  }
  
  private formatRound(round: any): TradingRound {
    return {
      uuid: round.uuid,
      id: round.id,
      stockCode: round.stockCode,
      stockName: round.stockName,
      stockSource: round.stockSource || undefined,
      roundNumber: round.roundNumber,
      status: round.status,
      openDate: round.openDate.toISOString(),
      closeDate: round.closeDate?.toISOString(),
      totalProfit: round.totalProfit ? parseFloat(round.totalProfit) : undefined,
      strategyId: round.strategyId ?? null,
      createdAt: round.createdAt.toISOString(),
      updatedAt: round.updatedAt.toISOString(),
    };
  }
}

export const tradingRoundService = new TradingRoundService();
