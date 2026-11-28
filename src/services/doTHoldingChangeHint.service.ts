import { and, asc, desc, eq, gte, isNull, lt, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { holdingSnapshots, intradayTRecords, operationRecords, stockPool } from '../db/schema.js';
import { DoTError, dateKeyToDayEnd, dateKeyToDayStart, num, toDateKey } from '../utils/doTCommon.js';
import { isTradingDay } from '../utils/tradingDays.js';
import { classifySecurityType } from '../utils/securityType.js';
import { DOT_DIRECTION } from '../constants/doTParams.js';

/**
 * 持股数量变动提示（只读）
 *
 * 为什么需要：
 *   个人复盘页需要感知「今日持股数量较上一交易日多了/少了多少」，由工作流判断
 *   多=正T（BUY_FIRST）、少=反T（SELL_FIRST），再在全局聊天窗主动询问是否登记首腿。
 *   既有 doTSellHintService 只覆盖「卖出/减少」，buyPlanDetect 又依赖操作记录，
 *   纯持股快照差值的变化没有任何入口，因此单独提供一份双向检测。
 *
 * 数据来源（与 doTSellHintService 同源）：
 *   1) operation_records 的「证券买入/证券卖出」成交（有价格/时间，最准确）；
 *   2) 未导入操作记录时，用 holding_snapshots 相邻两次持股数差值推断，
 *      价格按当日快照现价估算（用户可在确认卡片里改）。
 * 本服务不写任何表。
 */

const BUY_DIRECTION = '证券买入';
const SELL_DIRECTION = '证券卖出';

/** 最小交易单位：股票/ETF 100 股，可转债 10 张 */
const LOT_SIZE: Record<'STOCK' | 'ETF' | 'CB', number> = { STOCK: 100, ETF: 100, CB: 10 };

export type DoTHoldingChangeDirection = 'BUY_FIRST' | 'SELL_FIRST';
export type DoTHoldingChangeSource = 'OPERATION' | 'SNAPSHOT';

export interface DoTHoldingChangeTrade {
  recordId: number;
  /** 成交时间；快照差值为空字符串 */
  tradeTime: string;
  price: number;
  qty: number;
}

export interface DoTHoldingChangeHint {
  stockCode: string;
  stockName: string;
  securityType: 'STOCK' | 'ETF' | 'CB';
  tradeDate: string;
  /** 对比基准日（上一快照日期） */
  prevSnapshotDate: string;
  prevQty: number;
  currentQty: number;
  /** 净变动：正=增持，负=减持 */
  deltaQty: number;
  direction: DoTHoldingChangeDirection;
  source: DoTHoldingChangeSource;
  trades: DoTHoldingChangeTrade[];
  totalTradedQty: number;
  registeredQty: number;
  uncoveredQty: number;
  /** 未覆盖成交加权均价（操作记录）或当日快照现价估算（快照差值） */
  avgPrice: number;
  holdingQty: number;
  frozenQty: number;
  sellableQty: number;
  /** 建议首腿数量：min(未覆盖, 可卖底仓) 按最小交易单位向下取整 */
  suggestedQty: number;
  eligible: boolean;
  reason?: string;
}

export const doTHoldingChangeHintService = {
  /**
   * 查询某股票某交易日的持股数量变动
   * @returns null 表示无需提示（无对比基准 / 数量未变 / 已清仓 / 已被做T覆盖 / 非交易日）
   */
  async getHoldingChangeHint(
    userId: number,
    tradeDate: string,
    stockCode: string,
  ): Promise<DoTHoldingChangeHint | null> {
    if (!/^\d{6}$/.test(stockCode)) throw new DoTError(1001, '股票代码需为 6 位数字');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate) || Number.isNaN(dateKeyToDayStart(tradeDate).getTime())) {
      throw new DoTError(1001, '日期格式无效，应为 YYYY-MM-DD');
    }
    // 非交易日没有成交与快照变化，直接放弃提示
    if (!isTradingDay(tradeDate)) return null;

    const dayStart = dateKeyToDayStart(tradeDate);
    const dayEnd = dateKeyToDayEnd(tradeDate);
    const db = getDb();

    const [holding] = await db
      .select({
        stockName: stockPool.stockName,
        securityType: stockPool.securityType,
        quantity: stockPool.quantity,
        latestPrice: stockPool.latestPrice,
        costPrice: stockPool.costPrice,
        gridFrozenQty: stockPool.gridFrozenQty,
        stockLock: stockPool.stockLock,
        marketStatus: stockPool.marketStatus,
      })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        eq(stockPool.stockCode, stockCode),
        isNull(stockPool.deletedAt),
      ))
      .limit(1);
    // 已清仓（或无持仓记录）无法做T
    if (!holding || num(holding.quantity) <= 0) return null;

    // 今日快照与上一快照：用于计算持股数量净变动
    const [currentSnap] = await db
      .select({
        quantity: holdingSnapshots.quantity,
        latestPrice: holdingSnapshots.latestPrice,
        snapshotDate: holdingSnapshots.snapshotDate,
      })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        eq(holdingSnapshots.stockCode, stockCode),
        gte(holdingSnapshots.snapshotDate, dayStart),
        lte(holdingSnapshots.snapshotDate, dayEnd),
      ))
      .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
      .limit(1);
    const [prevSnap] = await db
      .select({
        quantity: holdingSnapshots.quantity,
        snapshotDate: holdingSnapshots.snapshotDate,
      })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        eq(holdingSnapshots.stockCode, stockCode),
        lt(holdingSnapshots.snapshotDate, dayStart),
      ))
      .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
      .limit(1);

    // 没有上一快照就没有对比基准，不能臆造「今天比昨天多/少」
    if (!prevSnap) return null;
    const prevQty = num(prevSnap.quantity);
    const currentQty = currentSnap ? num(currentSnap.quantity) : num(holding.quantity);
    const deltaQty = currentQty - prevQty;
    if (deltaQty === 0) return null;

    const direction: DoTHoldingChangeDirection = deltaQty > 0
      ? DOT_DIRECTION.BUY_FIRST
      : DOT_DIRECTION.SELL_FIRST;

    // 已登记的同方向首腿：不区分状态，已结束/已转基数的同样视为已覆盖，避免重复提示
    const registeredRows = await db
      .select({ openQty: intradayTRecords.openQty })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.stockCode, stockCode),
        eq(intradayTRecords.direction, direction),
        gte(intradayTRecords.tradeDate, dayStart),
        lte(intradayTRecords.tradeDate, dayEnd),
        isNull(intradayTRecords.deletedAt),
      ));
    const registeredQty = registeredRows.reduce((sum, row) => sum + num(row.openQty), 0);

    // 1) 优先使用操作记录里的真实成交
    const opDirection = direction === DOT_DIRECTION.BUY_FIRST ? BUY_DIRECTION : SELL_DIRECTION;
    const tradeRows = await db
      .select({
        id: operationRecords.id,
        tradeTime: operationRecords.tradeTime,
        avgPrice: operationRecords.avgPrice,
        quantity: operationRecords.quantity,
      })
      .from(operationRecords)
      .where(and(
        eq(operationRecords.userId, userId),
        eq(operationRecords.tradeDate, tradeDate),
        eq(operationRecords.stockCode, stockCode),
        eq(operationRecords.direction, opDirection),
        isNull(operationRecords.deletedAt),
      ))
      .orderBy(asc(operationRecords.tradeTime), asc(operationRecords.id));

    let source: DoTHoldingChangeSource = 'OPERATION';
    let totalTradedQty = 0;
    let uncoveredQty = 0;
    let uncoveredAmount = 0;
    const trades: DoTHoldingChangeTrade[] = [];

    if (tradeRows.length > 0) {
      // 按成交时间 FIFO 扣减已覆盖数量，剩余部分才是未登记做T的成交
      let coverLeft = registeredQty;
      for (const row of tradeRows) {
        const qty = Math.abs(num(row.quantity));
        if (qty <= 0) continue;
        totalTradedQty += qty;
        let left = qty;
        if (coverLeft > 0) {
          const used = Math.min(coverLeft, left);
          coverLeft -= used;
          left -= used;
        }
        if (left <= 0) continue;
        const price = num(row.avgPrice);
        uncoveredQty += left;
        uncoveredAmount += price * left;
        trades.push({
          recordId: Number(row.id),
          tradeTime: row.tradeTime,
          price,
          qty: left,
        });
      }
    } else {
      // 2) 没有操作记录时：用相邻快照的持股数差值推断（用户确认后才登记）
      source = 'SNAPSHOT';
      const deltaAbs = Math.abs(deltaQty);
      totalTradedQty = deltaAbs;
      const left = Math.max(0, deltaAbs - registeredQty);
      if (left > 0) {
        const estimatePrice = num(currentSnap?.latestPrice)
          || num(holding.latestPrice)
          || num(holding.costPrice);
        uncoveredQty = left;
        uncoveredAmount = left * estimatePrice;
        trades.push({
          recordId: 0,
          tradeTime: '',
          price: estimatePrice,
          qty: left,
        });
      }
    }

    if (uncoveredQty <= 0) return null;

    const securityType = (String(holding.securityType || '') || classifySecurityType(stockCode, holding.stockName)) as
      'STOCK' | 'ETF' | 'CB';
    const priceDigits = securityType === 'STOCK' ? 2 : 3;
    const avgPrice = Number((uncoveredAmount / uncoveredQty).toFixed(priceDigits));

    const holdingQty = num(holding.quantity);
    const frozenQty = num(holding.gridFrozenQty) + num(holding.stockLock);
    const sellableQty = Math.max(0, holdingQty - frozenQty);
    const lot = LOT_SIZE[securityType] ?? 100;
    // 做T 校验要求数量为最小交易单位整数倍，提示值先按单位向下取整
    const suggestedQty = Math.floor(Math.min(uncoveredQty, sellableQty) / lot) * lot;

    const suspended = String(holding.marketStatus ?? '').includes('停牌');
    let reason: string | undefined;
    if (suspended) reason = '该股票停牌，暂不能登记做T';
    else if (suggestedQty <= 0) reason = '变动数量不足最小交易单位，无法登记做T';

    return {
      stockCode,
      stockName: holding.stockName || stockCode,
      securityType,
      tradeDate,
      prevSnapshotDate: toDateKey(prevSnap.snapshotDate),
      prevQty,
      currentQty,
      deltaQty,
      direction,
      source,
      trades,
      totalTradedQty,
      registeredQty,
      uncoveredQty,
      avgPrice,
      holdingQty,
      frozenQty,
      sellableQty,
      suggestedQty,
      eligible: !suspended && suggestedQty > 0,
      reason,
    };
  },
};
