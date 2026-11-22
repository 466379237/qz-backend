/**
 * 股票基数服务
 *
 * 口径（见《05-方案评审与P0实施计划》4.2）：
 *   1) 首次成交数量默认为基数：新增股票 FIRST_TRADE / 存量持仓 CARRY / 计划成交 PLAN_FILL；
 *   2) 正T、倒T 不直接改基数，检测时按「未完成做T的 (open_qty - close_qty)」动态折算；
 *   3) 用户可手动把某笔成交或某笔做T记录转为基数（MANUAL / T_RECORD）。
 */
import { and, eq, inArray, isNull, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockBaselines, intradayTRecords, stockPool } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import {
  BASELINE_SOURCE,
  BASELINE_STATUS,
  type BaselineSource,
} from '../constants/buyPlanParams.js';
import { DOT_DIRECTION, DOT_STATUS } from '../constants/doTParams.js';

/** 基数行（drizzle 推导类型别名，避免各处重复写） */
export type StockBaselineRow = typeof stockBaselines.$inferSelect;

/** 写入基数入参 */
export interface UpsertBaselineInput {
  userId: number;
  stockCode: string;
  stockName: string;
  securityType?: string;
  baselineQty: number;
  baselineShareBalance: number;
  baselineTradeDate: string;
  baselineSource: BaselineSource;
  planId?: number | null;
  note?: string | null;
}

/** 手动转基数入参 */
export interface ResetBaselineInput {
  stockCode: string;
  stockName?: string;
  baselineQty?: number;
  baselineShareBalance?: number;
  /** 指定做T记录：数量取首腿 openQty，余额取当前 stock_pool.quantity */
  tRecordId?: number;
  note?: string;
}

function assertQty(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${label}必须为正整数`);
  }
  return n;
}

export const buyPlanBaselineService = {
  /** 查某用户某标的的基数（含 BROKEN，调用方自行判断 status） */
  async getBaseline(userId: number, stockCode: string): Promise<StockBaselineRow | null> {
    const db = getDb();
    const [row] = await db
      .select()
      .from(stockBaselines)
      .where(and(
        eq(stockBaselines.userId, userId),
        eq(stockBaselines.stockCode, stockCode),
      ))
      .limit(1);
    return row ?? null;
  },

  /** 是否已存在有效基数（status=SET） */
  async hasSetBaseline(userId: number, stockCode: string): Promise<boolean> {
    const row = await this.getBaseline(userId, stockCode);
    return Boolean(row && row.status === BASELINE_STATUS.SET);
  },

  /**
   * 写入 / 更新基数
   *
   * 只在「首次成交 / 计划首次成交 / 手动转基数」时调用；
   * 检测流程必须先判断 !hasSetBaseline 再调用，避免每日重跑把基数刷成当天余额。
   */
  async upsertBaseline(input: UpsertBaselineInput): Promise<StockBaselineRow> {
    const baselineQty = assertQty(input.baselineQty, '基数数量');
    const baselineShareBalance = assertQty(input.baselineShareBalance, '基数余额');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.baselineTradeDate)) {
      throw new Error('基数成交日格式无效，应为 YYYY-MM-DD');
    }

    const db = getDb();
    const existing = await this.getBaseline(input.userId, input.stockCode);
    if (existing) {
      await db.update(stockBaselines).set({
        stockName: input.stockName,
        securityType: input.securityType ?? existing.securityType,
        baselineQty,
        baselineShareBalance,
        baselineTradeDate: input.baselineTradeDate,
        baselineSource: input.baselineSource,
        status: BASELINE_STATUS.SET,
        planId: input.planId ?? null,
        note: input.note === undefined ? existing.note : input.note,
        updatedAt: new Date(),
      }).where(eq(stockBaselines.id, existing.id));
      const fresh = await this.getBaseline(input.userId, input.stockCode);
      return fresh as StockBaselineRow;
    }

    await db.insert(stockBaselines).values({
      uuid: generateUuid(),
      userId: input.userId,
      stockCode: input.stockCode,
      stockName: input.stockName,
      securityType: input.securityType ?? 'STOCK',
      baselineQty,
      baselineShareBalance,
      baselineTradeDate: input.baselineTradeDate,
      baselineSource: input.baselineSource,
      status: BASELINE_STATUS.SET,
      planId: input.planId ?? null,
      note: input.note ?? null,
    });
    const created = await this.getBaseline(input.userId, input.stockCode);
    return created as StockBaselineRow;
  },

  /**
   * 未完成做T对持仓的净影响（带符号）
   *
   *   正T（BUY_FIRST）首腿买入 → 实际持仓比基数多 (openQty - closeQty)，符号为 +；
   *   倒T（SELL_FIRST）首腿卖出 → 实际持仓比基数少 (openQty - closeQty)，符号为 -；
   *   已 FILLED 的记录 openQty = closeQty，净影响为 0，不参与计算。
   */
  async computeOpenTAdjust(userId: number, stockCode: string, tradeDate: string): Promise<number> {
    const db = getDb();
    const rows = await db
      .select({
        direction: intradayTRecords.direction,
        openQty: intradayTRecords.openQty,
        closeQty: intradayTRecords.closeQty,
      })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.stockCode, stockCode),
        inArray(intradayTRecords.status, [DOT_STATUS.OPEN, DOT_STATUS.PARTIAL]),
        lte(intradayTRecords.tradeDate, new Date(`${tradeDate}T00:00:00`)),
        isNull(intradayTRecords.deletedAt),
      ));

    return rows.reduce((sum, row) => {
      const remaining = (Number(row.openQty) || 0) - (Number(row.closeQty) || 0);
      if (remaining <= 0) return sum;
      return row.direction === DOT_DIRECTION.BUY_FIRST ? sum + remaining : sum - remaining;
    }, 0);
  },

  /** 按基数 + 未完成做T 折算出的「应有持仓」 */
  async getExpectedBalance(userId: number, baseline: StockBaselineRow, tradeDate: string): Promise<number> {
    const adjust = await this.computeOpenTAdjust(userId, baseline.stockCode, tradeDate);
    return (Number(baseline.baselineShareBalance) || 0) + adjust;
  },

  /**
   * 手动转基数
   *
   * - 传 tRecordId：数量取该记录首腿 openQty，余额取当前 stock_pool.quantity；
   * - 否则 requirement：baselineQty 与 baselineShareBalance 必填。
   */
  async resetBaseline(userId: number, input: ResetBaselineInput): Promise<StockBaselineRow> {
    const stockCode = String(input.stockCode ?? '').trim();
    if (!/^\d{6}$/.test(stockCode)) throw new Error('股票代码需为 6 位数字');

    const db = getDb();
    let qty: number;
    let balance: number;
    let stockName = String(input.stockName ?? '').trim();
    let source: BaselineSource = BASELINE_SOURCE.MANUAL;
    let planId: number | null = null;

    if (input.tRecordId) {
      const [record] = await db
        .select()
        .from(intradayTRecords)
        .where(and(
          eq(intradayTRecords.id, Number(input.tRecordId)),
          eq(intradayTRecords.userId, userId),
          isNull(intradayTRecords.deletedAt),
        ))
        .limit(1);
      if (!record) throw new Error('做T记录不存在');
      if (record.stockCode !== stockCode) throw new Error('做T记录与股票代码不匹配');
      qty = assertQty(record.openQty, '做T首腿数量');
      stockName = stockName || record.stockName;
      const [pool] = await db
        .select({ quantity: stockPool.quantity })
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, stockCode),
          isNull(stockPool.deletedAt),
        ))
        .limit(1);
      balance = Number(pool?.quantity) > 0 ? Number(pool?.quantity) : qty;
      source = BASELINE_SOURCE.T_RECORD;
    } else {
      qty = assertQty(input.baselineQty, '基数数量');
      balance = assertQty(input.baselineShareBalance, '基数余额');
    }

    if (!stockName) {
      const [pool] = await db
        .select({ stockName: stockPool.stockName })
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, stockCode),
          isNull(stockPool.deletedAt),
        ))
        .limit(1);
      stockName = pool?.stockName || stockCode;
    }

    const { baselineTradeDate } = this.todayKey();
    return this.upsertBaseline({
      userId,
      stockCode,
      stockName,
      baselineQty: qty,
      baselineShareBalance: balance,
      baselineTradeDate,
      baselineSource: source,
      planId,
      note: input.note ?? null,
    });
  },

  /** 服务器本地日期键（手动转基数按「今天起生效」记账） */
  todayKey(): { baselineTradeDate: string } {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return { baselineTradeDate: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` };
  },
};
