/**
 * 股票基数服务
 *
 * 口径（见《05-方案评审与P0实施计划》4.2）：
 *   1) 首次成交数量默认为基数：新增股票 FIRST_TRADE / 存量持仓 CARRY / 计划成交 PLAN_FILL；
 *   2) 正T、倒T 不直接改基数，检测时按「未完成做T的 (open_qty - close_qty)」动态折算；
 *   3) 用户可手动把某笔成交或某笔做T记录转为基数（MANUAL / T_RECORD）。
 */
import { and, desc, eq, inArray, isNull, lte, ne, or } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockBaselines, intradayTRecords, stockPool } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { DoTError } from '../utils/doTCommon.js';
import {
  BASELINE_SOURCE,
  BASELINE_STATUS,
  type BaselineSource,
} from '../constants/buyPlanParams.js';
import { DOT_DIRECTION, DOT_STATUS } from '../constants/doTParams.js';

/** 基数行（drizzle 推导类型别名，避免各处重复写） */
export type StockBaselineRow = typeof stockBaselines.$inferSelect;

/**
 * 做T数口径：排除网格交易（trigger_mode = 'GRID'）。
 *
 * 网格没有「定量」—— 它是一组按档位反复买卖的规则，open_qty 只是某档的买入股数，
 * 不是一笔待平仓的做T计划，也不计入做T数。
 * trigger_mode 为 NULL 的是普通做T记录，必须保留。
 * 与前端复盘条件单的 EXCLUDED_MODES 同一口径。
 */
const notGridCondition = () => or(
  isNull(intradayTRecords.triggerMode),
  ne(intradayTRecords.triggerMode, 'GRID'),
);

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

/** 做T数转基数入参（单条/批量共用） */
export interface ConvertDoTToBaselineInput {
  stockCode: string;
  /** 做T记录ID列表（1~100 条，任一非法整批回滚） */
  recordIds: number[];
  note?: string;
}

/** 做T持股条目（持仓详情页做T专属模块列表） */
export interface DoTHoldingItem {
  id: number;
  tradeDate: string;
  direction: string;
  openPrice: string;
  openQty: number;
  closeQty: number;
  remainingQty: number;
  status: string;
  note: string | null;
  openTime: Date;
}

/** 单只股票持股数量三类口径 */
export interface StockShareQuantityView {
  stockCode: string;
  stockName: string;
  baseline: StockBaselineRow | null;
  /** 实际持仓（stock_pool.quantity，快照口径，仅展示） */
  holdingQty: number;
  /** 正T剩余合计 */
  dotBuyQty: number;
  /** 反T待回买合计 */
  dotSellQty: number;
  /** 做T数净额（正T − 反T） */
  dotQty: number;
  items: DoTHoldingItem[];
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
        // 已转基数的记录不再参与折算，避免基数与做T数重复计算
        isNull(intradayTRecords.baselineConvertedAt),
        // 网格没有定量，不计入做T数
        notGridCondition(),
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

  /**
   * 单只股票持股数量三类口径（基数 / 做T数 / 实际持仓）
   *
   * 做T数来源：未完成（OPEN/PARTIAL）且未转基数的做T剩余数量，
   * 与 computeOpenTAdjust 同一口径（正T +，反T −）；三类口径分别统计、互不干扰。
   */
  async listStockShareQuantity(userId: number, stockCode: string): Promise<StockShareQuantityView> {
    const code = String(stockCode ?? '').trim();
    if (!/^\d{6}$/.test(code)) throw new DoTError(1001, '股票代码需为 6 位数字');

    const db = getDb();
    const [baseline, poolRows] = await Promise.all([
      this.getBaseline(userId, code),
      db
        .select({ quantity: stockPool.quantity, stockName: stockPool.stockName })
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          eq(stockPool.stockCode, code),
          isNull(stockPool.deletedAt),
        ))
        .limit(1),
    ]);

    const rows = await db
      .select({
        id: intradayTRecords.id,
        tradeDate: intradayTRecords.tradeDate,
        direction: intradayTRecords.direction,
        openPrice: intradayTRecords.openPrice,
        openQty: intradayTRecords.openQty,
        closeQty: intradayTRecords.closeQty,
        status: intradayTRecords.status,
        note: intradayTRecords.note,
        openTime: intradayTRecords.openTime,
      })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        eq(intradayTRecords.stockCode, code),
        inArray(intradayTRecords.status, [DOT_STATUS.OPEN, DOT_STATUS.PARTIAL]),
        isNull(intradayTRecords.deletedAt),
        isNull(intradayTRecords.baselineConvertedAt),
        // 网格没有定量，不计入做T数（也不出现在「做T持股」列表里）
        notGridCondition(),
      ))
      .orderBy(desc(intradayTRecords.tradeDate), desc(intradayTRecords.openTime));

    const items: DoTHoldingItem[] = [];
    let dotBuyQty = 0;
    let dotSellQty = 0;
    for (const row of rows) {
      const remainingQty = (Number(row.openQty) || 0) - (Number(row.closeQty) || 0);
      if (remainingQty <= 0) continue;
      if (row.direction === DOT_DIRECTION.BUY_FIRST) dotBuyQty += remainingQty;
      else dotSellQty += remainingQty;
      items.push({
        id: Number(row.id),
        tradeDate: String(row.tradeDate),
        direction: row.direction,
        openPrice: String(row.openPrice),
        openQty: Number(row.openQty) || 0,
        closeQty: Number(row.closeQty) || 0,
        remainingQty,
        status: row.status,
        note: row.note,
        openTime: row.openTime,
      });
    }

    return {
      stockCode: code,
      stockName: poolRows[0]?.stockName || baseline?.stockName || code,
      baseline,
      holdingQty: Number(poolRows[0]?.quantity) || 0,
      dotBuyQty,
      dotSellQty,
      dotQty: dotBuyQty - dotSellQty,
      items,
    };
  },

  /**
   * 做T数转基数（单条 / 批量，单事务整批回滚）
   *
   * 口径（已与用户确认）：正T剩余增加基数，反T待回买减少基数；
   * 转换后记录置 ABANDONED 并写 baseline_converted_at，从做T数与做T模块列表移除，
   * 主表与分笔明细保留审计。
   */
  async convertDoTToBaseline(
    userId: number,
    input: ConvertDoTToBaselineInput,
  ): Promise<{
    baseline: StockBaselineRow;
    delta: number;
    convertedIds: number[];
    dotQtyAfter: number;
  }> {
    const code = String(input.stockCode ?? '').trim();
    if (!/^\d{6}$/.test(code)) throw new DoTError(1001, '股票代码需为 6 位数字');

    const ids = [...new Set(
      (input.recordIds ?? [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0),
    )];
    if (ids.length === 0) throw new DoTError(1001, '请选择要转为基数的做T记录');
    if (ids.length > 100) throw new DoTError(1001, '单次最多转换 100 条做T记录');

    const db = getDb();
    const converted = await db.transaction(async (tx) => {
      // 事务内锁定目标记录，避免并发转换同一做T记录
      const rows = await tx
        .select({
          id: intradayTRecords.id,
          direction: intradayTRecords.direction,
          openQty: intradayTRecords.openQty,
          closeQty: intradayTRecords.closeQty,
          status: intradayTRecords.status,
          note: intradayTRecords.note,
          baselineConvertedAt: intradayTRecords.baselineConvertedAt,
        })
        .from(intradayTRecords)
        .where(and(
          eq(intradayTRecords.userId, userId),
          eq(intradayTRecords.stockCode, code),
          inArray(intradayTRecords.id, ids),
          isNull(intradayTRecords.deletedAt),
        ))
        .for('update');

      // 越权/不存在统一 1005，不暴露记录存在性
      if (rows.length !== ids.length) {
        throw new DoTError(1005, '部分做T记录不存在或不属于当前用户');
      }

      let delta = 0;
      const remainMap = new Map<number, number>();
      for (const row of rows) {
        if (row.status !== DOT_STATUS.OPEN && row.status !== DOT_STATUS.PARTIAL) {
          throw new DoTError(2001, '仅未完成的做T记录可转为基数');
        }
        if (row.baselineConvertedAt) {
          throw new DoTError(2001, '该做T记录已转为基数，请刷新后重试');
        }
        const remainingQty = (Number(row.openQty) || 0) - (Number(row.closeQty) || 0);
        if (remainingQty <= 0) {
          throw new DoTError(2001, '做T剩余数量为 0，无法转为基数');
        }
        remainMap.set(Number(row.id), remainingQty);
        delta += row.direction === DOT_DIRECTION.BUY_FIRST ? remainingQty : -remainingQty;
      }

      const [baselineRow] = await tx
        .select()
        .from(stockBaselines)
        .where(and(
          eq(stockBaselines.userId, userId),
          eq(stockBaselines.stockCode, code),
        ))
        .limit(1)
        .for('update');

      if (!baselineRow) {
        throw new DoTError(2001, '该股票尚未建立基数，请先在个人复盘页设为基数');
      }

      const newQty = (Number(baselineRow.baselineQty) || 0) + delta;
      const newBalance = (Number(baselineRow.baselineShareBalance) || 0) + delta;
      if (newQty <= 0 || newBalance <= 0) {
        throw new DoTError(2001, '转换后基数需大于 0，请检查反T待回买数量');
      }

      const convertAt = new Date();
      const { baselineTradeDate } = this.todayKey();
      const convertNote = `做T转基数 ${delta >= 0 ? '+' : ''}${delta} 股`;
      const mergedNote = [baselineRow.note, convertNote]
        .filter(Boolean)
        .join('；')
        .slice(0, 255);

      await tx
        .update(stockBaselines)
        .set({
          baselineQty: newQty,
          baselineShareBalance: newBalance,
          baselineTradeDate,
          baselineSource: BASELINE_SOURCE.T_RECORD,
          status: BASELINE_STATUS.SET,
          note: mergedNote,
          updatedAt: convertAt,
        })
        .where(eq(stockBaselines.id, baselineRow.id));

      for (const row of rows) {
        const remainingQty = remainMap.get(Number(row.id)) ?? 0;
        const rowNote = [row.note, `已转基数 ${remainingQty} 股`]
          .filter(Boolean)
          .join('；')
          .slice(0, 255);
        await tx
          .update(intradayTRecords)
          .set({
            status: DOT_STATUS.ABANDONED,
            baselineConvertedAt: convertAt,
            baselineConvertedBy: userId,
            note: rowNote,
            updatedAt: convertAt,
          })
          .where(eq(intradayTRecords.id, row.id));
      }

      const [fresh] = await tx
        .select()
        .from(stockBaselines)
        .where(eq(stockBaselines.id, baselineRow.id))
        .limit(1);

      return { baseline: fresh as StockBaselineRow, delta, convertedIds: ids };
    });

    const { baselineTradeDate } = this.todayKey();
    const dotQtyAfter = await this.computeOpenTAdjust(userId, code, baselineTradeDate);
    return { ...converted, dotQtyAfter };
  },

  /** 服务器本地日期键（手动转基数按「今天起生效」记账） */
  todayKey(): { baselineTradeDate: string } {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return { baselineTradeDate: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` };
  },
};
