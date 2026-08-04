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
   * @param stockCode 股票代码
   * @param stockName 股票名称
   * @param openDate 开仓时间
   * @param stockSource 股票来源（开仓时从 stock_pool 同步，用于按来源统计历史轮次盈亏）
   */
  async getOrCreateActiveRound(
    stockCode: string,
    stockName: string,
    openDate: Date,
    stockSource?: string,
  ): Promise<TradingRound> {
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
      const round = this.formatRound(activeRound[0]);
      // 回填：已有活跃轮次但 stockSource 为空，且当前传入了 stockSource，则补写
      if (!round.stockSource && stockSource) {
        await db
          .update(tradingRounds)
          .set({ stockSource, updatedAt: new Date() })
          .where(eq(tradingRounds.id, round.id));
        round.stockSource = stockSource;
      }
      return round;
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

    // 创建新轮次，写入 stockSource
    const result = await db
      .insert(tradingRounds)
      .values({
        uuid: generateUuid(),
        stockCode,
        stockName,
        stockSource: stockSource || null,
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
      reviewHoldings: await this.getRoundReviewHoldings(round),
    };
  }

  /**
   * 获取轮次期间该股票的复盘持股记录
   * 通过时间范围关联：reviewTime 在 [openDate, closeDate 或当前时间] 之间
   * @param round 轮次记录（数据库原始行，含 stockCode/openDate/closeDate）
   */
  private async getRoundReviewHoldings(round: any): Promise<RoundDetail['reviewHoldings']> {
    const db = getDb();
    // 已结束轮次取平仓时间，进行中轮次取当前时间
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
          eq(reviewHoldings.stockCode, round.stockCode),
          between(reviewRecords.reviewTime, round.openDate, endTime),
          isNull(reviewRecords.deletedAt)
        )
      )
      .orderBy(desc(reviewRecords.reviewTime));

    // decimal 字段转换为数字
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
  
  /**
   * 格式化轮次数据
   */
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
      createdAt: round.createdAt.toISOString(),
      updatedAt: round.updatedAt.toISOString(),
    };
  }
}

export const tradingRoundService = new TradingRoundService();
