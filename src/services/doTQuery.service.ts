import { and, asc, desc, eq, gte, inArray, isNull, like, lte, or, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  intradayTRecords,
  intradayTConditionLogs,
  doTWatchStocks,
} from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import {
  DoTError,
  assertDateKey,
  dateKeyToDayEnd,
  dateKeyToDayStart,
  formatLocalDateTime,
  formatDoTRecord,
  num,
} from '../utils/doTCommon.js';
import { roundMoney } from '../modules/data-analysis/providers/business/doT.provider.js';
import { loadDoTConfig } from './doTConfig.service.js';
import { calcFloatProfit, doTQuoteService } from './doTQuote.service.js';
import {
  DOT_CONDITION_ORDER_STATUS,
  DOT_DIRECTION,
  DOT_STATUS,
  DOT_WATCH_STATUS,
} from '../constants/doTParams.js';
import type { DoTConditionOrderStatus, DoTDirection } from '../constants/doTParams.js';

/**
 * 日内做T 查询服务（列表 / 统计 / 条件单标记）
 *
 * 列表一律显式瘦投影 + 服务端分页，避免宽行 filesort 触发 ER_OUT_OF_SORTMEMORY（项目已有先例）。
 */

/** 列表/统计查询参数（与前端 query 一一对应） */
export interface DoTListQuery {
  page?: number;
  pageSize?: number;
  direction?: string;
  status?: string;
  stockCode?: string;
  conditionOrderStatus?: string;
  keyword?: string;
  dateFrom?: string;
  dateTo?: string;
  sortField?: string;
  sortOrder?: 'asc' | 'desc';
}

/** 排序字段白名单（禁止把用户输入直接拼进 order by） */
const SORT_FIELD_MAP = {
  openTime: intradayTRecords.openTime,
  tradeDate: intradayTRecords.tradeDate,
  createdAt: intradayTRecords.createdAt,
  realizedProfit: intradayTRecords.realizedProfit,
  openAmount: intradayTRecords.openAmount,
} as const;

export class DoTQueryService {
  /** 列表（服务端分页 + 显式瘦投影；备注截断 60 字，不返回大字段） */
  async listRecords(userId: number, query: DoTListQuery) {
    const page = Math.max(1, Math.trunc(num(query.page, 1)));
    const pageSizeRaw = Math.trunc(num(query.pageSize, 20));
    if (pageSizeRaw <= 0 || pageSizeRaw > 100) {
      throw new DoTError(1001, 'pageSize 需在 1-100 之间');
    }
    const pageSize = pageSizeRaw;
    if (query.direction && !Object.values(DOT_DIRECTION).includes(query.direction as DoTDirection)) {
      throw new DoTError(1001, 'direction 参数无效');
    }
    if (query.status && !Object.values(DOT_STATUS).includes(query.status as any)) {
      throw new DoTError(1001, 'status 参数无效');
    }
    if (query.conditionOrderStatus
      && !Object.values(DOT_CONDITION_ORDER_STATUS).includes(query.conditionOrderStatus as DoTConditionOrderStatus)) {
      throw new DoTError(1001, 'conditionOrderStatus 参数无效');
    }
    assertDateKey(query.dateFrom, 'dateFrom');
    assertDateKey(query.dateTo, 'dateTo');

    const db = getDb();
    const conditions = [
      eq(intradayTRecords.userId, userId),
      isNull(intradayTRecords.deletedAt),
      query.direction ? eq(intradayTRecords.direction, query.direction) : undefined,
      query.status ? eq(intradayTRecords.status, query.status) : undefined,
      query.stockCode ? eq(intradayTRecords.stockCode, query.stockCode) : undefined,
      query.conditionOrderStatus ? eq(intradayTRecords.conditionOrderStatus, query.conditionOrderStatus) : undefined,
      query.dateFrom ? gte(intradayTRecords.tradeDate, dateKeyToDayStart(query.dateFrom)) : undefined,
      query.dateTo ? lte(intradayTRecords.tradeDate, dateKeyToDayEnd(query.dateTo)) : undefined,
    ];

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)` })
      .from(intradayTRecords)
      .where(and(...conditions));

    const sortField = Object.prototype.hasOwnProperty.call(SORT_FIELD_MAP, String(query.sortField ?? ''))
      ? String(query.sortField)
      : 'openTime';
    const order = query.sortOrder === 'asc' ? asc : desc;

    const rows = await db
      .select({
        id: intradayTRecords.id,
        uuid: intradayTRecords.uuid,
        stockCode: intradayTRecords.stockCode,
        stockName: intradayTRecords.stockName,
        securityType: intradayTRecords.securityType,
        tradeDate: intradayTRecords.tradeDate,
        direction: intradayTRecords.direction,
        openSide: intradayTRecords.openSide,
        openPrice: intradayTRecords.openPrice,
        openQty: intradayTRecords.openQty,
        openAmount: intradayTRecords.openAmount,
        openTime: intradayTRecords.openTime,
        openFeeCommission: intradayTRecords.openFeeCommission,
        openFeeStamp: intradayTRecords.openFeeStamp,
        openFeeTransfer: intradayTRecords.openFeeTransfer,
        openFeeOther: intradayTRecords.openFeeOther,
        feeOverride: intradayTRecords.feeOverride,
        targetMode: intradayTRecords.targetMode,
        targetRate: intradayTRecords.targetRate,
        targetAmount: intradayTRecords.targetAmount,
        breakevenClosePrice: intradayTRecords.breakevenClosePrice,
        targetClosePrice: intradayTRecords.targetClosePrice,
        closeQty: intradayTRecords.closeQty,
        closeAvgPrice: intradayTRecords.closeAvgPrice,
        closeAmount: intradayTRecords.closeAmount,
        closeFee: intradayTRecords.closeFee,
        closeTime: intradayTRecords.closeTime,
        status: intradayTRecords.status,
        realizedProfit: intradayTRecords.realizedProfit,
        realizedProfitRate: intradayTRecords.realizedProfitRate,
        costDilution: intradayTRecords.costDilution,
        conditionOrderStatus: intradayTRecords.conditionOrderStatus,
        conditionOrderNote: intradayTRecords.conditionOrderNote,
        conditionOrderUpdatedAt: intradayTRecords.conditionOrderUpdatedAt,
        // 条件单：列表展示需要（详情已由 formatDoTRecord 输出）
        triggerMode: intradayTRecords.triggerMode,
        triggerParams: intradayTRecords.triggerParams,
        triggerMonitorPrice: intradayTRecords.triggerMonitorPrice,
        triggerPct: intradayTRecords.triggerPct,
        triggerTargetPrice: intradayTRecords.triggerTargetPrice,
        trainingOrderId: intradayTRecords.trainingOrderId,
        // 已转基数的记录不再给「转换」入口（个人复盘条件单卡片用）
        baselineConvertedAt: intradayTRecords.baselineConvertedAt,
        note: intradayTRecords.note,
        createdAt: intradayTRecords.createdAt,
        updatedAt: intradayTRecords.updatedAt,
      })
      .from(intradayTRecords)
      .where(and(...conditions))
      .orderBy(order(SORT_FIELD_MAP[sortField as keyof typeof SORT_FIELD_MAP]))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    // 实时行情：只对当日未完成记录取价（首页做T卡片/列表共用），
    // 交易时段内经调度器批量取价，非交易时段零请求；stale>90s 不展示并给出原因。
    const openRows = rows.filter((r) => r.status === DOT_STATUS.OPEN || r.status === DOT_STATUS.PARTIAL);
    const openCodes = [...new Set(openRows.map((r) => r.stockCode))];
    const quoteMap = await doTQuoteService.getListQuotes(openCodes, new Set(openCodes));
    const feeParams = openRows.length > 0 ? (await loadDoTConfig()).fee : null;

    const list = rows.map((row) => {
      const formatted = formatDoTRecord(row);
      if (formatted.note) formatted.note = formatted.note.slice(0, 60);
      const quote = quoteMap.get(row.stockCode);
      const isOpen = row.status === DOT_STATUS.OPEN || row.status === DOT_STATUS.PARTIAL;
      const fp = isOpen && feeParams
        ? calcFloatProfit({
          direction: row.direction,
          securityType: row.securityType,
          openAmount: num(row.openAmount),
          openFeeTotal: num(row.openFeeCommission) + num(row.openFeeStamp)
            + num(row.openFeeTransfer) + num(row.openFeeOther),
          closeAmount: num(row.closeAmount),
          closeFee: num(row.closeFee),
          openQty: num(row.openQty),
          closeQty: num(row.closeQty),
          targetAmount: num(row.targetAmount) || null,
          breakevenClosePrice: num(row.breakevenClosePrice),
        }, quote?.currentPrice ?? null, feeParams)
        : { floatProfit: null, diffTarget: null, diffBreakeven: null };
      return {
        ...formatted,
        currentPrice: quote?.currentPrice ?? null,
        priceDirection: quote?.priceDirection ?? null,
        changePct: quote?.changePct ?? null,
        quoteReason: quote?.reason ?? 'not_applicable',
        quoteTime: quote?.quoteTime ?? null,
        floatProfit: fp.floatProfit,
        diffTarget: fp.diffTarget,
        diffBreakeven: fp.diffBreakeven,
      };
    });

    return { list, total: num(total), page, pageSize };
  }

  /**
   * 统计摘要（统一列表页统计条）
   *
   * 口径：
   *   - 记录侧计数（待回买/待回卖/已完成/已结束/未挂条件单/净收益）沿用原口径；
   *   - 新增监听侧计数（监控中/已过期）与两类总数（recordTotal/watchTotal）；
   *   - 统一状态 EXPIRED = 记录 EXPIRED + 监听过期，避免前端两个口径；
   *   - 统计条始终展示两类合计，因此**忽略 entryType / status**，但共用日期、代码、关键词、条件单筛选。
   *   - WATCH 的日期口径与统一列表一致：monitor_start_at（加监听的时间）。
   */
  async getStats(userId: number, query: DoTListQuery) {
    const db = getDb();
    assertDateKey(query.dateFrom, 'dateFrom');
    assertDateKey(query.dateTo, 'dateTo');
    const keyword = String(query.keyword ?? '').trim().replace(/[%_]/g, '').slice(0, 32);

    const base = [
      eq(intradayTRecords.userId, userId),
      isNull(intradayTRecords.deletedAt),
      query.direction ? eq(intradayTRecords.direction, query.direction) : undefined,
      query.stockCode ? eq(intradayTRecords.stockCode, query.stockCode) : undefined,
      query.conditionOrderStatus ? eq(intradayTRecords.conditionOrderStatus, query.conditionOrderStatus) : undefined,
      query.dateFrom ? gte(intradayTRecords.tradeDate, dateKeyToDayStart(query.dateFrom)) : undefined,
      query.dateTo ? lte(intradayTRecords.tradeDate, dateKeyToDayEnd(query.dateTo)) : undefined,
      keyword
        ? or(
          like(intradayTRecords.stockCode, `%${keyword}%`),
          like(intradayTRecords.stockName, `%${keyword}%`),
        )
        : undefined,
    ];
    const activeStatus = inArray(intradayTRecords.status, [DOT_STATUS.OPEN, DOT_STATUS.PARTIAL]);

    const countWhere = async (extra: any[]) => {
      const [{ total }] = await db
        .select({ total: sql<number>`count(*)` })
        .from(intradayTRecords)
        .where(and(...base, ...extra));
      return num(total);
    };

    const pendingBuy = await countWhere([activeStatus, eq(intradayTRecords.direction, DOT_DIRECTION.SELL_FIRST)]);
    const pendingSell = await countWhere([activeStatus, eq(intradayTRecords.direction, DOT_DIRECTION.BUY_FIRST)]);
    const closed = await countWhere([eq(intradayTRecords.status, DOT_STATUS.FILLED)]);
    const abandoned = await countWhere([eq(intradayTRecords.status, DOT_STATUS.ABANDONED)]);
    const recordExpired = await countWhere([eq(intradayTRecords.status, DOT_STATUS.EXPIRED)]);
    const recordTotal = await countWhere([]);
    const noConditionOrder = await countWhere([
      activeStatus,
      inArray(intradayTRecords.conditionOrderStatus, [
        DOT_CONDITION_ORDER_STATUS.NONE,
        DOT_CONDITION_ORDER_STATUS.CANCELLED,
      ]),
    ]);

    const [profitRow] = await db
      .select({ total: sql<number>`coalesce(sum(${intradayTRecords.realizedProfit}), 0)` })
      .from(intradayTRecords)
      .where(and(...base, eq(intradayTRecords.status, DOT_STATUS.FILLED)));

    const watchBase = [
      eq(doTWatchStocks.userId, userId),
      isNull(doTWatchStocks.deletedAt),
      query.stockCode ? eq(doTWatchStocks.stockCode, query.stockCode) : undefined,
      query.dateFrom ? gte(doTWatchStocks.monitorStartAt, dateKeyToDayStart(query.dateFrom)) : undefined,
      query.dateTo ? lte(doTWatchStocks.monitorStartAt, dateKeyToDayEnd(query.dateTo)) : undefined,
      keyword
        ? or(
          like(doTWatchStocks.stockCode, `%${keyword}%`),
          like(doTWatchStocks.stockName, `%${keyword}%`),
        )
        : undefined,
    ];
    const now = new Date();
    // 时间窗在 JS 侧判定（原因同统一列表：DATETIME 驱动时区与 raw sql Date 参数格式不一致）
    const activeCodes = await this.activeRecordCodes(userId);
    const watchRows = await db
      .select({
        stockCode: doTWatchStocks.stockCode,
        status: doTWatchStocks.monitorStatus,
        endAt: doTWatchStocks.monitorEndAt,
      })
      .from(doTWatchStocks)
      .where(and(...watchBase));
    // 与统一列表同口径：监听侧只统计「正在做T还没结束」的股票，避免统计条与列表对不上
    const watchScopeRows = watchRows.filter((row) => activeCodes.has(row.stockCode));
    const toTime = (value: unknown) => {
      const date = value instanceof Date ? value : new Date(String(value));
      return Number.isNaN(date.getTime()) ? 0 : date.getTime();
    };
    const watchExpired = watchScopeRows.filter((row) => row.status === DOT_WATCH_STATUS.EXPIRED
      || toTime(row.endAt) <= now.getTime()).length;
    const monitoring = watchScopeRows.length - watchExpired;
    const watchTotal = watchScopeRows.length;

    return {
      pendingBuy,
      pendingSell,
      closed,
      abandoned,
      noConditionOrder,
      netProfit: roundMoney(num(profitRow?.total)),
      monitoring,
      /** 统一「已过期」= 记录 EXPIRED + 监听过期 */
      expired: watchExpired + recordExpired,
      recordTotal,
      watchTotal,
    };
  }

  /**
   * 条件单标记（单条/批量 ≤100，整批事务）
   * 任一条记录不存在/不属于当前用户 → 抛错回滚，并在 details 返回 missingIds
   */
  async markConditionOrder(userId: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const status = String(payload.status ?? '').toUpperCase();
    if (!Object.values(DOT_CONDITION_ORDER_STATUS).includes(status as DoTConditionOrderStatus)) {
      throw new DoTError(1001, '条件单状态无效（NONE/PENDING/PLACED/CANCELLED）');
    }
    const rawIds = Array.isArray(payload.ids) ? payload.ids : (payload.id !== undefined ? [payload.id] : []);
    const ids = [...new Set(rawIds.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0))];
    if (!ids.length) throw new DoTError(1001, '请选择要标记的做T 记录');
    if (ids.length > 100) throw new DoTError(1001, '单次最多标记 100 条');
    const note = typeof payload.note === 'string' ? payload.note.slice(0, 128) : null;
    const batchId = ids.length > 1
      ? `${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}${Math.random().toString(36).slice(2, 6)}`
      : null;

    const db = getDb();
    return db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: intradayTRecords.id,
          conditionOrderStatus: intradayTRecords.conditionOrderStatus,
        })
        .from(intradayTRecords)
        .where(and(
          eq(intradayTRecords.userId, userId),
          inArray(intradayTRecords.id, ids),
          isNull(intradayTRecords.deletedAt),
        ))
        .for('update');

      const found = new Set<number>(rows.map((row: any) => row.id));
      const missingIds = ids.filter((id) => !found.has(id));
      if (missingIds.length > 0) {
        throw new DoTError(1005, '部分记录不存在或无权限，整批已回滚', { missingIds });
      }

      const now = new Date();
      for (const row of rows as any[]) {
        await tx.update(intradayTRecords).set({
          conditionOrderStatus: status,
          conditionOrderNote: note,
          conditionOrderUpdatedAt: now,
          conditionOrderUpdatedBy: userId,
          updatedAt: now,
        }).where(eq(intradayTRecords.id, row.id));

        await tx.insert(intradayTConditionLogs).values({
          uuid: generateUuid(),
          userId,
          recordId: row.id,
          fromStatus: row.conditionOrderStatus,
          toStatus: status,
          note,
          batchId,
          operatedBy: userId,
          operatedAt: now,
        });
      }
      return { batchId, updatedIds: ids, failed: [] as Array<{ id: number; reason: string }> };
    });
  }

  /** 存在未完成做T 记录（OPEN/PARTIAL）的股票集合（统计条监听侧口径） */
  private async activeRecordCodes(userId: number): Promise<Set<string>> {
    const db = getDb();
    const rows = await db
      .select({ stockCode: intradayTRecords.stockCode })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        isNull(intradayTRecords.deletedAt),
        inArray(intradayTRecords.status, [DOT_STATUS.OPEN, DOT_STATUS.PARTIAL]),
      ));
    return new Set(rows.map((row) => row.stockCode));
  }
}

export const doTQueryService = new DoTQueryService();
