import { eq, and, desc, isNull, sql, between, asc, gte, lt } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { tradingRounds, trades, reviewHoldings, reviewRecords, holdingSnapshots, clearedHoldingsHistory } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import type { TradingRound, RoundDetail, ReviewHoldingInfo } from '../types/index.js';
import { toBeijingIso } from '../config/timezone.js';

/**
 * 本地时区 YYYY-MM-DD 日期键（轮次边界按「日历日」粒度比较，避免时区偏移）
 */
function toDateKey(d: Date | string): string {
  const date = d instanceof Date ? d : new Date(d);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 本地时区某日 00:00:00（SQL 下界：覆盖该日全部复盘，避免与快照 15:00 的时差漏查） */
function dayStart(key: string): Date {
  return new Date(`${key}T00:00:00`);
}

/** 本地时区某日次日 00:00:00（SQL 上界） */
function nextDayStart(key: string): Date {
  const d = new Date(`${key}T00:00:00`);
  d.setDate(d.getDate() + 1);
  return d;
}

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
   * 优先使用「快照驱动轮次」（通用规则：持股为 0 即轮次边界），
   * 无快照的股票回退遗留交易口径 trading_rounds
   */
  async getRoundHistory(userId: number, stockCode: string): Promise<TradingRound[]> {
    const db = getDb();

    // 快照驱动：先查该股票全部快照（按上传顺序 id 升序；该表无 deleted_at 列，不加过滤）
    const snapshots = await db
      .select()
      .from(holdingSnapshots)
      .where(
        and(
          eq(holdingSnapshots.userId, userId),
          eq(holdingSnapshots.stockCode, stockCode)
        )
      )
      .orderBy(asc(holdingSnapshots.id));

    if (snapshots.length > 0) {
      // 清零记录：补充「上传批次缺席型」清零边界（同日无任何快照的 close_date）
      const cleared = await db
        .select({ closeDate: clearedHoldingsHistory.closeDate })
        .from(clearedHoldingsHistory)
        .where(
          and(
            eq(clearedHoldingsHistory.userId, userId),
            eq(clearedHoldingsHistory.stockCode, stockCode),
            isNull(clearedHoldingsHistory.deletedAt)
          )
        );

      const stockName = snapshots[0].stockName;
      // buildSnapshotRounds 返回时已按 roundNumber 降序（最新轮在前）
      return this.buildSnapshotRounds(stockCode, stockName, snapshots, cleared.map(c => c.closeDate));
    }

    // 遗留回退：无快照股票走交易口径（原逻辑原样保留）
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
   * 获取轮次详情（含关联复盘）
   * 快照驱动分支：按 roundNumber 定位轮次，复盘关联区间为 [本轮openDate, 下一轮openDate)
   */
  async getRoundDetail(userId: number, stockCode: string, roundId: number): Promise<RoundDetail | null> {
    const db = getDb();

    const snapshots = await db
      .select()
      .from(holdingSnapshots)
      .where(
        and(
          eq(holdingSnapshots.userId, userId),
          eq(holdingSnapshots.stockCode, stockCode)
        )
      )
      .orderBy(asc(holdingSnapshots.id));

    if (snapshots.length > 0) {
      const cleared = await db
        .select({ closeDate: clearedHoldingsHistory.closeDate })
        .from(clearedHoldingsHistory)
        .where(
          and(
            eq(clearedHoldingsHistory.userId, userId),
            eq(clearedHoldingsHistory.stockCode, stockCode),
            isNull(clearedHoldingsHistory.deletedAt)
          )
        );

      const stockName = snapshots[0].stockName;
      // 保持最旧在前，便于按 roundNumber 顺序定位
      const rounds = this.buildSnapshotRounds(stockCode, stockName, snapshots, cleared.map(c => c.closeDate))
        .sort((a, b) => a.roundNumber - b.roundNumber);
      const round = rounds.find(r => r.roundNumber === roundId);
      if (!round) return null;

      // 复盘关联上界 = 下一轮 openDate；最后一轮（进行中）无上界，关联至当前
      const nextRound = rounds.find(r => r.roundNumber === roundId + 1);
      const reviewHoldings = await this.getRoundReviewHoldingsByRange(
        userId,
        stockCode,
        new Date(round.openDate),
        nextRound ? new Date(nextRound.openDate) : null,
      );

      return {
        ...round,
        trades: [], // 系统无交易模块，快照口径轮次无交易记录
        reviewHoldings,
      };
    }

    // 遗留回退：按 trading_rounds.id 查（原逻辑原样保留）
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
        tradeDate: toBeijingIso(t.tradeTime),
        source: t.source,
        relatedSignalId: t.relatedSignalId,
        parseConfidence: t.parseConfidence ? parseFloat(t.parseConfidence) : null,
        parseStatus: t.parseStatus as 'SUCCESS' | 'FAILED' | 'MANUAL',
        manualCorrected: t.manualCorrected,
        note: t.note,
        reason: t.reason,
        createdAt: toBeijingIso(t.createdAt),
        updatedAt: toBeijingIso(t.updatedAt),
      })),
      reviewHoldings: await this.getRoundReviewHoldings(userId, round),
    };
  }

  /**
   * 构建快照驱动轮次列表（读时推导，通用：任意股票/后续新增股票自动生效）
   *
   * 规则：轮次边界 = 该股票任何一天「持股为 0」：
   *   1) holding_snapshots 中 quantity <= 0 的快照日期（明确清零）
   *   2) cleared_holdings_history.close_date 中「当天不存在任何快照」的日期（上传批次缺席型清零）
   * 边界之后第一条 quantity > 0 快照开启下一轮；顺序编号：最早=第1轮，最新=总轮数
   */
  private buildSnapshotRounds(
    stockCode: string,
    stockName: string,
    snapshots: any[],
    clearedDates: Date[],
  ): TradingRound[] {
    // 1) 边界合并（日历日期粒度，去重排序）
    const zeroDates = Array.from(new Set(
      snapshots.filter(s => s.quantity <= 0).map(s => toDateKey(s.snapshotDate))
    ));
    const snapDateSet = new Set(snapshots.map(s => toDateKey(s.snapshotDate)));
    const extraDates = Array.from(new Set(
      clearedDates.filter(d => !snapDateSet.has(toDateKey(d))).map(d => toDateKey(d))
    ));
    const boundaries = Array.from(new Set([...zeroDates, ...extraDates])).sort();

    // 2) 按 id（上传顺序）遍历正持仓快照，边界处切分轮次
    const rounds: (TradingRound & { records: any[] })[] = [];
    const positiveSnapshots = snapshots
      .filter(s => s.quantity > 0)
      .sort((a, b) => a.id - b.id);
    let current: (TradingRound & { records: any[] }) | null = null;
    let b = 0;

    for (const p of positiveSnapshots) {
      const pKey = toDateKey(p.snapshotDate);
      // 先结算落在 (current.openDate, p.snapshotDate] 区间内的边界
      while (b < boundaries.length) {
        const boundary = boundaries[b];
        if (boundary > pKey) break;
        if (current && boundary > toDateKey(current.openDate)) {
          current.closeDate = `${boundary}T00:00:00.000Z`;
          current.status = 'CLOSED';
          current = null;
        }
        b++;
      }

      if (!current) {
        current = {
          id: rounds.length + 1,
          uuid: `snap-${stockCode}-${rounds.length + 1}`,
          stockCode,
          stockName,
          roundNumber: rounds.length + 1,
          status: 'ACTIVE',
          openDate: toBeijingIso(p.snapshotDate),
          createdAt: toBeijingIso(p.snapshotDate),
          updatedAt: toBeijingIso(p.snapshotDate),
          records: [],
        };
        rounds.push(current);
      }
      current.records.push(p);
    }

    // 3) 结尾未结算边界（最后一段持仓清零后无重建仓，或从未重建仓）
    while (b < boundaries.length) {
      if (current) {
        current.closeDate = `${boundaries[b]}T00:00:00.000Z`;
        current.status = 'CLOSED';
        current = null;
      }
      b++;
    }

    // 剔除 records（内部字段），返回最新轮在前
    return rounds
      .map(({ records, ...round }) => round as TradingRound)
      .sort((a, b) => b.roundNumber - a.roundNumber);
  }

  /**
   * 获取轮次期间该股票的复盘持股记录（遗留交易口径：BETWEEN 闭区间）
   */
  private async getRoundReviewHoldings(userId: number, round: any): Promise<ReviewHoldingInfo[]> {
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

    return holdingsResult.map(h => this.mapReviewHolding(h));
  }

  /**
   * 查询快照驱动轮次期间的复盘持股记录
   * 关联区间 [本轮openDate, 下一轮openDate)，按「日历日」粒度归属轮次：
   * 快照落库时间为 15:00、复盘落库时间多为当日 00:00Z，直接比较 datetime 会把
   * 下一轮开仓当日的复盘误归入上一轮，因此以日期键过滤（当天复盘归属当天轮次）
   */
  private async getRoundReviewHoldingsByRange(
    userId: number,
    stockCode: string,
    startTime: Date,
    endTime: Date | null,
  ): Promise<ReviewHoldingInfo[]> {
    const db = getDb();
    const startKey = toDateKey(startTime);
    const endKey = endTime ? toDateKey(endTime) : null;

    // SQL 范围放宽到整日历日（下界=开仓日 00:00，上界=下一轮开仓日次日 00:00），再在 JS 按日期键精过滤
    const conditions: any[] = [
      eq(reviewRecords.userId, userId),
      eq(reviewHoldings.stockCode, stockCode),
      gte(reviewRecords.reviewTime, dayStart(startKey)),
      isNull(reviewRecords.deletedAt),
    ];
    if (endKey) {
      conditions.push(lt(reviewRecords.reviewTime, nextDayStart(endKey)));
    }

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
      .where(and(...conditions))
      .orderBy(desc(reviewRecords.reviewTime));

    return holdingsResult
      .filter(h => {
        const k = toDateKey(h.reviewTime);
        return k >= startKey && (!endKey || k < endKey);
      })
      .map(h => this.mapReviewHolding(h));
  }

  /** 复盘持股记录字段映射（两处查询共用） */
  private mapReviewHolding(h: any): ReviewHoldingInfo {
    return {
      reviewTime: toBeijingIso(h.reviewTime),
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
    };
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
      openDate: toBeijingIso(round.openDate),
      closeDate: toBeijingIso(round.closeDate),
      totalProfit: round.totalProfit ? parseFloat(round.totalProfit) : undefined,
      strategyId: round.strategyId ?? null,
      createdAt: toBeijingIso(round.createdAt),
      updatedAt: toBeijingIso(round.updatedAt),
    };
  }
}

export const tradingRoundService = new TradingRoundService();
