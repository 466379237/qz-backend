import { eq, and, isNull, gte, gt, lt, asc, inArray, desc, count, sql } from 'drizzle-orm';
import { generateUuid } from '../utils/uuid.js';
import { getDb } from '../config/database.js';
import { weeklyReviews, weeklyReviewStocks, holdingSnapshots, stockPool } from '../db/schema.js';
import { prevTradingDay } from '../utils/tradingDays.js';
import { logger } from '../utils/logger.js';

/** 个股决策枚举 */
export const WEEKLY_DECISIONS = ['HOLD', 'REDUCE', 'SELL'] as const;
export type WeeklyDecision = (typeof WEEKLY_DECISIONS)[number];

/** 周复盘个股决策入参 */
export interface WeeklyReviewStockDto {
  stockCode: string;
  stockName: string;
  decision: string;
  reason?: string | null;
  weekStartPrice?: number | string | null;
  weekEndPrice?: number | string | null;
  weekChangePct?: number | string | null;
  weekPnl?: number | string | null;
}

/** 周复盘保存入参 */
export interface SaveWeeklyReviewDto {
  weekStartDate: string;
  weekEndDate: string;
  investmentDirection?: string | null;
  notes?: string | null;
  stocks?: WeeklyReviewStockDto[];
}

/** 本地时区日期键 YYYY-MM-DD（date 列字符串直接截取，datetime 按本地时区转换） */
function toDateKey(d: Date | string): string {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
  const date = d instanceof Date ? d : new Date(d);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 本地时区某日 00:00:00 */
function dayStart(key: string): Date {
  return new Date(`${key}T00:00:00`);
}

/** 本地时区今天 YYYY-MM-DD */
function todayKey(): string {
  return toDateKey(new Date());
}

/** 规范化日期入参为 YYYY-MM-DD（非法值返回 null） */
function normalizeDateStr(value: string | null | undefined): string | null {
  if (!value) return null;
  const s = String(value).trim();
  // 已是 YYYY-MM-DD 或 ISO 字符串（取前 10 位）
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return toDateKey(d);
}

/** decimal 字符串 → number（null 安全） */
function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}

/**
 * 周复盘服务
 * 数据来源：holding_snapshots（周区间内持仓快照序列，每只股票的周内盈亏/走势）
 * 决策落库：weekly_reviews（主表，按用户+周起始日唯一）+ weekly_review_stocks（个股决策，替换式写入）
 */
export class WeeklyReviewService {
  /**
   * 周内持仓数据：按「周区间内出现过持仓（quantity>0）的股票」分组，
   * 输出周初价/周末价/周涨跌幅/周末浮盈/趋势，供周复盘页表格展示与决策填写。
   *
   * 当前周兜底：所选周包含今天且周内完全没有快照时（如周一刚开盘），
   * 回退到「上一个 A 股交易日」的持仓快照展示；此时周初价/周涨跌幅为空（待本周有快照后再算），
   * 并返回实际快照日期 dataDate 供前端标注数据时效。
   */
  async getWeekData(userId: number, startDate: string, endDate: string) {
    const start = normalizeDateStr(startDate);
    const end = normalizeDateStr(endDate);
    if (!start || !end) throw new Error('周起始日/结束日格式无效');

    const db = getDb();
    // snapshot_date 为 datetime，范围取 [周一 00:00, 周日次日 00:00)
    const rangeStart = dayStart(start);
    const rangeEndExclusive = dayStart(end);
    rangeEndExclusive.setDate(rangeEndExclusive.getDate() + 1);

    // 瘦投影：仅取周盈亏/走势所需字段（禁全列，避免宽表 + 大字段开销）
    const rows = await db
      .select({
        snapshotDate: holdingSnapshots.snapshotDate,
        stockCode: holdingSnapshots.stockCode,
        stockName: holdingSnapshots.stockName,
        quantity: holdingSnapshots.quantity,
        latestPrice: holdingSnapshots.latestPrice,
        costPrice: holdingSnapshots.costPrice,
        unrealizedPnl: holdingSnapshots.unrealizedPnl,
        pnlRatio: holdingSnapshots.pnlRatio,
        trendType: holdingSnapshots.trendType,
        trendDays: holdingSnapshots.trendDays,
      })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        gte(holdingSnapshots.snapshotDate, rangeStart),
        lt(holdingSnapshots.snapshotDate, rangeEndExclusive),
      ))
      .orderBy(holdingSnapshots.snapshotDate);

    const today = todayKey();
    const isCurrentWeek = today >= start && today <= end;

    // 当前周完全没有快照：回退到上一个交易日快照（周初价/周涨跌留空）
    if (rows.length === 0 && isCurrentWeek) {
      const fallback = await this.getLatestHeldSnapshot(userId, prevTradingDay(today));
      if (fallback.stocks.length) {
        return {
          weekStartDate: start,
          weekEndDate: end,
          isCurrentWeek,
          fallback: true,
          dataDate: fallback.dataDate,
          stocks: fallback.stocks,
        };
      }
    }

    // 按股票分组（组内已按快照时间升序）；仅保留周内出现过持仓的股票
    const groupMap = new Map<string, typeof rows>();
    for (const r of rows) {
      if (!groupMap.has(r.stockCode)) groupMap.set(r.stockCode, []);
      groupMap.get(r.stockCode)!.push(r);
    }

    const stocks = Array.from(groupMap.values())
      .map((list) => {
        const heldList = list.filter((r) => r.quantity > 0);
        if (!heldList.length) return null;

        const first = heldList[0];
        const last = heldList[heldList.length - 1];
        const startPrice = num(first.latestPrice);
        const endPrice = num(last.latestPrice);
        const changePct = startPrice && startPrice !== 0 && endPrice !== null
          ? Number((((endPrice - startPrice) / startPrice) * 100).toFixed(2))
          : null;

        return {
          stockCode: first.stockCode,
          stockName: last.stockName || first.stockName,
          weekStartPrice: startPrice,
          weekEndPrice: endPrice,
          // 成本价取周内末条快照（与 weekEndPrice/weekPnl 同一时点口径）
          costPrice: num(last.costPrice),
          weekChangePct: changePct,
          weekPnl: num(last.unrealizedPnl),
          weekPnlRatio: num(last.pnlRatio),
          quantity: last.quantity,
          trendType: last.trendType || null,
          trendDays: last.trendDays ?? null,
          // 周内逐日明细：供前端展开查看走势
          days: heldList.map((r) => ({
            date: toDateKey(r.snapshotDate),
            latestPrice: num(r.latestPrice),
            unrealizedPnl: num(r.unrealizedPnl),
            pnlRatio: num(r.pnlRatio),
            trendType: r.trendType || null,
          })),
        };
      })
      .filter((s): s is NonNullable<typeof s> => s !== null)
      // 按周末浮盈降序（亏损最多排最后），便于优先处理弱势股
      .sort((a, b) => {
        const pnlA = a.weekPnl ?? Number.NEGATIVE_INFINITY;
        const pnlB = b.weekPnl ?? Number.NEGATIVE_INFINITY;
        if (pnlA === pnlB) return 0;
        return pnlB - pnlA;
      });

    return {
      weekStartDate: start,
      weekEndDate: end,
      isCurrentWeek,
      fallback: false,
      dataDate: null,
      stocks,
    };
  }

  /**
   * 当前周无快照时的兜底数据：取「上一个交易日（含）之前」最近一个有快照的交易日批次。
   * - 只取该批次当天的快照（避免把更早的老快照当成当前持仓，历史脏数据里可能有未清零的旧行）；
   * - 每股按 id 升序覆盖，取该日最后一次上传的数据；
   * - 再与 stock_pool 当前持仓（quantity>0）取交集，确保展示的都是当前仍持有的股票；
   * - 周初价/周涨跌幅留空，避免把跨周数据伪造成本周涨跌。
   * @param maxDateKey 兜底截止业务日期（上一个交易日 YYYY-MM-DD）
   */
  private async getLatestHeldSnapshot(userId: number, maxDateKey: string) {
    const db = getDb();
    const rangeEndExclusive = dayStart(maxDateKey);
    rangeEndExclusive.setDate(rangeEndExclusive.getDate() + 1);

    // 1) 找到截止日前最近一个有快照的业务日期（上一个交易日当天没有上传时继续往前找）
    const [latestDay] = await db
      .select({ snapshotDate: holdingSnapshots.snapshotDate })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        lt(holdingSnapshots.snapshotDate, rangeEndExclusive),
      ))
      .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
      .limit(1);
    if (!latestDay) return { dataDate: null, stocks: [] };

    const dataDate = toDateKey(latestDay.snapshotDate);
    const dayStartAt = dayStart(dataDate);
    const dayEndExclusive = dayStart(dataDate);
    dayEndExclusive.setDate(dayEndExclusive.getDate() + 1);

    // 2) 只取该交易日批次的明细
    const rows = await db
      .select({
        snapshotDate: holdingSnapshots.snapshotDate,
        stockCode: holdingSnapshots.stockCode,
        stockName: holdingSnapshots.stockName,
        quantity: holdingSnapshots.quantity,
        latestPrice: holdingSnapshots.latestPrice,
        costPrice: holdingSnapshots.costPrice,
        unrealizedPnl: holdingSnapshots.unrealizedPnl,
        pnlRatio: holdingSnapshots.pnlRatio,
        trendType: holdingSnapshots.trendType,
        trendDays: holdingSnapshots.trendDays,
      })
      .from(holdingSnapshots)
      .where(and(
        eq(holdingSnapshots.userId, userId),
        gte(holdingSnapshots.snapshotDate, dayStartAt),
        lt(holdingSnapshots.snapshotDate, dayEndExclusive),
      ))
      .orderBy(asc(holdingSnapshots.id));

    // 3) 当前实际持仓（以 stock_pool 为准，避免历史遗留的未清零旧快照被翻出来）
    const poolRows = await db
      .select({ stockCode: stockPool.stockCode })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        gt(stockPool.quantity, 0),
        isNull(stockPool.deletedAt),
      ));
    const heldCodes = new Set(poolRows.map((p) => p.stockCode));

    const latestMap = new Map<string, (typeof rows)[number]>();
    for (const r of rows) latestMap.set(r.stockCode, r);

    const stocks = Array.from(latestMap.values())
      .filter((r) => r.quantity > 0 && heldCodes.has(r.stockCode))
      .map((r) => {
        return {
          stockCode: r.stockCode,
          stockName: r.stockName,
          weekStartPrice: null,
          weekEndPrice: num(r.latestPrice),
          costPrice: num(r.costPrice),
          weekChangePct: null,
          weekPnl: num(r.unrealizedPnl),
          weekPnlRatio: num(r.pnlRatio),
          quantity: r.quantity,
          trendType: r.trendType || null,
          trendDays: r.trendDays ?? null,
          // 该批次实际快照日期（上一交易日未上传时可能是更早的交易日）
          dataDate,
          days: [{
            date: dataDate,
            latestPrice: num(r.latestPrice),
            unrealizedPnl: num(r.unrealizedPnl),
            pnlRatio: num(r.pnlRatio),
            trendType: r.trendType || null,
          }],
        };
      })
      // 与正常路径一致：按周末浮盈降序
      .sort((a, b) => {
        const pnlA = a.weekPnl ?? Number.NEGATIVE_INFINITY;
        const pnlB = b.weekPnl ?? Number.NEGATIVE_INFINITY;
        if (pnlA === pnlB) return 0;
        return pnlB - pnlA;
      });

    return { dataDate, stocks };
  }

  /**
   * 保存周复盘：主表按 (userId, weekStartDate) upsert（含软删恢复），个股决策替换式写入
   */
  async save(userId: number, data: SaveWeeklyReviewDto) {
    const weekStart = normalizeDateStr(data.weekStartDate);
    const weekEnd = normalizeDateStr(data.weekEndDate);
    if (!weekStart || !weekEnd) throw new Error('周起始日/结束日不能为空且格式为 YYYY-MM-DD');

    const stocks = Array.isArray(data.stocks) ? data.stocks : [];
    // 校验决策枚举合法（未选决策的行由前端过滤后提交）
    for (const s of stocks) {
      if (!WEEKLY_DECISIONS.includes(s.decision as WeeklyDecision)) {
        throw new Error(`决策值无效：${s.decision}（仅支持 HOLD/REDUCE/SELL）`);
      }
    }

    const db = getDb();
    const existing = await this.findByWeek(userId, weekStart);

    let reviewId: number;
    if (existing) {
      // 已存在（含已软删恢复场景）：更新主表
      reviewId = existing.id;
      await db
        .update(weeklyReviews)
        .set({
          weekEndDate: weekEnd,
          investmentDirection: data.investmentDirection ?? null,
          notes: data.notes ?? null,
          deletedAt: null,
          deletedBy: null,
          updatedAt: new Date(),
        })
        .where(eq(weeklyReviews.id, reviewId));
    } else {
      const result = await db
        .insert(weeklyReviews)
        .values({
          uuid: generateUuid(),
          userId,
          weekStartDate: weekStart,
          weekEndDate: weekEnd,
          investmentDirection: data.investmentDirection ?? null,
          notes: data.notes ?? null,
        })
        .$returningId();
      const id = result[0]?.id;
      if (!id) throw new Error('保存周复盘失败');
      reviewId = id;
    }

    // 个股决策替换式写入：软删旧明细 → 批量插入新明细
    await db.transaction(async (tx) => {
      await tx
        .update(weeklyReviewStocks)
        .set({ deletedAt: new Date() })
        .where(and(
          eq(weeklyReviewStocks.weeklyReviewId, reviewId),
          isNull(weeklyReviewStocks.deletedAt),
        ));

      if (stocks.length) {
        await tx.insert(weeklyReviewStocks).values(
          stocks.map((s) => ({
            weeklyReviewId: reviewId,
            stockCode: String(s.stockCode || '').trim().slice(0, 10),
            stockName: String(s.stockName || '').trim().slice(0, 32),
            decision: s.decision,
            reason: s.reason ?? null,
            weekStartPrice: s.weekStartPrice === null || s.weekStartPrice === undefined ? null : String(s.weekStartPrice),
            weekEndPrice: s.weekEndPrice === null || s.weekEndPrice === undefined ? null : String(s.weekEndPrice),
            weekChangePct: s.weekChangePct === null || s.weekChangePct === undefined ? null : String(s.weekChangePct),
            weekPnl: s.weekPnl === null || s.weekPnl === undefined ? null : String(s.weekPnl),
          })),
        );
      }
    });

    logger.info(`周复盘已保存: userId=${userId}, week=${weekStart}~${weekEnd}, 决策股数=${stocks.length}`);
    return this.getByWeek(userId, weekStart);
  }

  /** 按周回显（含软删恢复后的记录；无记录返回 null） */
  async getByWeek(userId: number, weekStartDate: string) {
    const weekStart = normalizeDateStr(weekStartDate);
    if (!weekStart) throw new Error('周起始日格式无效');

    const row = await this.findByWeek(userId, weekStart);
    if (!row || row.deletedAt) return null;

    const db = getDb();
    const stocks = await db
      .select()
      .from(weeklyReviewStocks)
      .where(and(
        eq(weeklyReviewStocks.weeklyReviewId, row.id),
        isNull(weeklyReviewStocks.deletedAt),
      ));

    return {
      id: row.id,
      uuid: row.uuid,
      weekStartDate: toDateKey(row.weekStartDate),
      weekEndDate: toDateKey(row.weekEndDate),
      investmentDirection: row.investmentDirection || '',
      notes: row.notes || '',
      updatedAt: row.updatedAt,
      stocks: stocks.map((s) => ({
        stockCode: s.stockCode,
        stockName: s.stockName,
        decision: s.decision,
        reason: s.reason || '',
        weekStartPrice: num(s.weekStartPrice),
        weekEndPrice: num(s.weekEndPrice),
        weekChangePct: num(s.weekChangePct),
        weekPnl: num(s.weekPnl),
      })),
    };
  }

  /**
   * 历史周复盘列表（瘦投影 + 文本截断，避免大字段拉取；按周起始日倒序）
   */
  async getList(userId: number, page = 1, pageSize = 10) {
    const db = getDb();
    const offset = (page - 1) * pageSize;
    const where = and(eq(weeklyReviews.userId, userId), isNull(weeklyReviews.deletedAt));

    const [totalRow] = await db
      .select({ total: count() })
      .from(weeklyReviews)
      .where(where);

    const list = await db
      .select({
        id: weeklyReviews.id,
        uuid: weeklyReviews.uuid,
        weekStartDate: weeklyReviews.weekStartDate,
        weekEndDate: weeklyReviews.weekEndDate,
        // 列表仅展示摘要：TEXT 字段截断返回
        directionBrief: sql<string | null>`substring(${weeklyReviews.investmentDirection}, 1, 100)`,
        updatedAt: weeklyReviews.updatedAt,
      })
      .from(weeklyReviews)
      .where(where)
      .orderBy(desc(weeklyReviews.weekStartDate))
      .limit(pageSize)
      .offset(offset);

    // 决策数：按 weeklyReviewId 一次性分组统计（避免 N+1）
    const ids = list.map((r) => r.id);
    const countMap = new Map<number, number>();
    if (ids.length) {
      const countRows = await db
        .select({
          weeklyReviewId: weeklyReviewStocks.weeklyReviewId,
          total: count(),
        })
        .from(weeklyReviewStocks)
        .where(and(
          inArray(weeklyReviewStocks.weeklyReviewId, ids),
          isNull(weeklyReviewStocks.deletedAt),
        ))
        .groupBy(weeklyReviewStocks.weeklyReviewId);
      for (const r of countRows) countMap.set(r.weeklyReviewId, r.total);
    }

    return {
      list: list.map((r) => ({
        id: r.id,
        uuid: r.uuid,
        weekStartDate: toDateKey(r.weekStartDate),
        weekEndDate: toDateKey(r.weekEndDate),
        directionBrief: r.directionBrief || '',
        stockCount: countMap.get(r.id) ?? 0,
        updatedAt: r.updatedAt,
      })),
      total: totalRow?.total ?? 0,
      page,
      pageSize,
    };
  }

  /** 软删除周复盘（主表 + 明细） */
  async remove(userId: number, id: number) {
    const db = getDb();
    const [row] = await db
      .select({ id: weeklyReviews.id })
      .from(weeklyReviews)
      .where(and(
        eq(weeklyReviews.id, id),
        eq(weeklyReviews.userId, userId),
        isNull(weeklyReviews.deletedAt),
      ))
      .limit(1);
    if (!row) throw new Error('周复盘不存在');

    const now = new Date();
    await db.transaction(async (tx) => {
      await tx
        .update(weeklyReviewStocks)
        .set({ deletedAt: now })
        .where(and(
          eq(weeklyReviewStocks.weeklyReviewId, id),
          isNull(weeklyReviewStocks.deletedAt),
        ));
      await tx
        .update(weeklyReviews)
        .set({ deletedAt: now, deletedBy: 'system', updatedAt: now })
        .where(eq(weeklyReviews.id, id));
    });
  }

  /** 按 (userId, weekStartDate) 查记录（含已软删，供 upsert 恢复判断） */
  private async findByWeek(userId: number, weekStartDate: string) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(weeklyReviews)
      .where(and(
        eq(weeklyReviews.userId, userId),
        eq(weeklyReviews.weekStartDate, weekStartDate),
      ))
      .limit(1);
    return row ?? null;
  }
}

export const weeklyReviewService = new WeeklyReviewService();