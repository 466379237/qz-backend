import { and, asc, desc, eq, gte, isNull, lt, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { holdingSnapshots, intradayTRecords, operationRecords, stockPool } from '../db/schema.js';
import { DoTError, dateKeyToDayEnd, dateKeyToDayStart, num } from '../utils/doTCommon.js';
import { isTradingDay } from '../utils/tradingDays.js';
import { classifySecurityType } from '../utils/securityType.js';
import { DOT_DIRECTION } from '../constants/doTParams.js';

/**
 * 做T 卖出提示（只读）
 *
 * 为什么单独一个服务：
 *   个人复盘页需要在「今日卖出、持股数减少，但尚未登记做T」时给出反T引导；
 *   既有的 buyPlanDetect 只处理持股增加（delta > 0），卖出侧被显式跳过。
 * 数据来源（按优先级）：
 *   1) operation_records 的「证券卖出」成交（有价格/时间，最准确）；
 *   2) 未导入操作记录时，用 holding_snapshots 的相邻两次持股数差值推断卖出，
 *      卖出价按当日快照现价估算（用户可在引导弹窗里改价）。
 * 本服务不写任何表，落库仍复用 doTRecordService。
 */

const SELL_DIRECTION = '证券卖出';

/** 最小交易单位：股票/ETF 100 股，可转债 10 张 */
const LOT_SIZE: Record<'STOCK' | 'ETF' | 'CB', number> = { STOCK: 100, ETF: 100, CB: 10 };

export type DoTSellHintSource = 'OPERATION' | 'SNAPSHOT';

export interface DoTSellHintSell {
  recordId: number;
  /** 成交时间；快照差值为空字符串 */
  tradeTime: string;
  price: number;
  qty: number;
}

export interface DoTSellHint {
  stockCode: string;
  stockName: string;
  tradeDate: string;
  /** 数据来源：操作记录卖出 / 持股快照数量差 */
  source: DoTSellHintSource;
  sells: DoTSellHintSell[];
  totalSellQty: number;
  registeredQty: number;
  uncoveredQty: number;
  /** 未覆盖卖出加权均价（操作记录）或当日快照现价估算（快照差值） */
  avgPrice: number;
  firstSellTime: string | null;
  holdingQty: number;
  frozenQty: number;
  sellableQty: number;
  /** 建议登记数量：min(未覆盖, 可卖底仓) 按最小交易单位向下取整 */
  suggestedQty: number;
  eligible: boolean;
  reason?: string;
}

export const doTSellHintService = {
  /**
   * 查询某股票某交易日的卖出提示
   * @returns null 表示无需提示（无卖出/持股未减少 / 已清仓 / 已被做T覆盖 / 非交易日）
   */
  async getSellHint(userId: number, tradeDate: string, stockCode: string): Promise<DoTSellHint | null> {
    if (!/^\d{6}$/.test(stockCode)) throw new DoTError(1001, '股票代码需为 6 位数字');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate) || Number.isNaN(dateKeyToDayStart(tradeDate).getTime())) {
      throw new DoTError(1001, '日期格式无效，应为 YYYY-MM-DD');
    }
    // 非交易日没有成交，直接放弃提示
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
    // 已清仓（或无持仓记录）无法登记做T
    if (!holding || num(holding.quantity) <= 0) return null;

    // 已登记的反T首腿：不区分状态，已结束/已转基数的卖出同样视为已覆盖，避免重复提示
    const registeredRows = await db
      .select({ openQty: intradayTRecords.openQty })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.stockCode, stockCode),
        eq(intradayTRecords.direction, DOT_DIRECTION.SELL_FIRST),
        gte(intradayTRecords.tradeDate, dayStart),
        lte(intradayTRecords.tradeDate, dayEnd),
        isNull(intradayTRecords.deletedAt),
      ));
    const registeredQty = registeredRows.reduce((sum, row) => sum + num(row.openQty), 0);

    // 当日与前一交易日快照：操作记录缺失时用持股数差值兜底
    const [currentSnap] = await db
      .select({ quantity: holdingSnapshots.quantity, latestPrice: holdingSnapshots.latestPrice })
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
      .select({ quantity: holdingSnapshots.quantity })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        eq(holdingSnapshots.stockCode, stockCode),
        lt(holdingSnapshots.snapshotDate, dayStart),
      ))
      .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
      .limit(1);

    // 1) 优先使用操作记录里的真实卖出成交
    const sellRows = await db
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
        eq(operationRecords.direction, SELL_DIRECTION),
        isNull(operationRecords.deletedAt),
      ))
      .orderBy(asc(operationRecords.tradeTime), asc(operationRecords.id));

    let source: DoTSellHintSource = 'OPERATION';
    let totalSellQty = 0;
    let uncoveredQty = 0;
    let uncoveredAmount = 0;
    let sells: DoTSellHintSell[] = [];

    if (sellRows.length > 0) {
      // 按成交时间 FIFO 扣减已覆盖数量，剩余部分才是未登记做T的卖出
      let coverLeft = registeredQty;
      for (const row of sellRows) {
        const qty = Math.abs(num(row.quantity));
        if (qty <= 0) continue;
        totalSellQty += qty;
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
        sells.push({
          recordId: Number(row.id),
          tradeTime: row.tradeTime,
          price,
          qty: left,
        });
      }
    } else if (prevSnap) {
      // 2) 没有操作记录时：用相邻快照的持股数减少量推断（用户确认后才登记）
      source = 'SNAPSHOT';
      const prevQty = num(prevSnap.quantity);
      const curQty = currentSnap ? num(currentSnap.quantity) : num(holding.quantity);
      const deltaQty = Math.max(0, prevQty - curQty);
      totalSellQty = deltaQty;
      const left = Math.max(0, deltaQty - registeredQty);
      if (left > 0) {
        const estimatePrice = num(currentSnap?.latestPrice)
          || num(holding.latestPrice)
          || num(holding.costPrice);
        uncoveredQty = left;
        uncoveredAmount = left * estimatePrice;
        sells = [{
          recordId: 0,
          tradeTime: '',
          price: estimatePrice,
          qty: left,
        }];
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
    else if (suggestedQty <= 0) reason = '当前可卖底仓不足最小交易单位，无法登记做T';

    return {
      stockCode,
      stockName: holding.stockName || stockCode,
      tradeDate,
      source,
      sells,
      totalSellQty,
      registeredQty,
      uncoveredQty,
      avgPrice,
      firstSellTime: sells[0]?.tradeTime || null,
      holdingQty,
      frozenQty,
      sellableQty,
      suggestedQty,
      eligible: !suspended && suggestedQty > 0,
      reason,
    };
  },
};
