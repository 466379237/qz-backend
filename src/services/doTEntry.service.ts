import { and, eq, gte, inArray, isNull, like, lte, or, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { doTWatchStocks, intradayTRecords, stockPool } from '../db/schema.js';
import {
  DoTError,
  assertDateKey,
  dateKeyToDayEnd,
  dateKeyToDayStart,
  formatLocalDateTime,
  num,
  nullableNum,
  toDateKey,
} from '../utils/doTCommon.js';
import { formatRemainingText } from '../utils/doTWatchWindow.js';
import {
  DOT_CONDITION_ORDER_STATUS,
  DOT_DIRECTION,
  DOT_ENTRY_STATUS,
  DOT_ENTRY_STATUS_BY_TYPE,
  DOT_ENTRY_STATUS_LABEL,
  DOT_ENTRY_TYPE,
  DOT_STATUS,
  DOT_WATCH_STATUS,
} from '../constants/doTParams.js';
import type {
  DoTConditionOrderStatus,
  DoTEntryStatus,
  DoTEntryType,
} from '../constants/doTParams.js';
import { loadDoTConfig } from './doTConfig.service.js';
import { calcFloatProfit, doTQuoteService } from './doTQuote.service.js';
import type { DoTFloatProfitInput, DoTQuoteReason } from './doTQuote.service.js';
import { distancePct, quoteSnapshot, STATUS_ORDER, toTime } from './doTEntryGroup.js';

/**
 * 统一列表查询（做T 记录 + 监听股票，GET /do-t/entries）
 *
 * 为什么不用 UNION：两张表字段差异大（记录有不亏/目标价与条件单，监听有到期窗口），
 * UNION 需要把两侧补齐成同一列集合并用 NULL 占位，SQL 可读性差且排序/分页要额外包一层；
 * 单用户的记录量级小（千级），采用「两侧分别按索引过滤 → 内存归并排序 → slice 分页」，
 * 只投影列表需要的瘦字段，没有大字段，性能可接受且分页无重复（(entryType,id) 天然唯一）。
 *
 * 日期口径：RECORD 用 trade_date；WATCH 用 monitor_start_at（「什么时候加的监听」），
 * 两者均按自然日 [dayStart, dayEnd] 区间比较。
 */

export interface DoTEntryQuery {
  entryType?: string;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  stockCode?: string;
  keyword?: string;
  conditionOrderStatus?: string;
  sortField?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

export interface DoTEntryItem {
  entryType: 'RECORD' | 'WATCH';
  id: number;
  recordUuid: string | null;
  watchId: number | null;
  stockCode: string;
  stockName: string;
  status: DoTEntryStatus;
  statusLabel: string;
  direction: string | null;
  openPrice: number | null;
  breakevenClosePrice: number | null;
  targetClosePrice: number | null;
  conditionOrderStatus: DoTConditionOrderStatus | null;
  monitorStartAt: string | null;
  monitorEndAt: string | null;
  remainingText: string | null;
  monitorDuration: string | null;
  targetPrice: number | null;
  note: string | null;
  updatedAt: string | null;
  inHolding: boolean;
  hasTodayRecord: boolean;
  /** 首腿成交时间（父行「无现价时退化为最后登记笔」与子行排序依据） */
  openTime: string | null;
  /** 首腿数量（父行合计与「最近一笔」标注） */
  openQty: number | null;
  /** 实时行情快照（监听行与未完成 RECORD 行合并；无数据为 null） */
  currentPrice: number | null;
  priceDirection: 'up' | 'down' | 'flat' | null;
  changePct: number | null;
  fetchIntervalSec: number | null;
  divergence: 'top' | 'bottom' | null;
  /** 浮盈（元）：假设此刻按现价平掉剩余数量，本轮做T 的预计净收益；监听行/已结束为 null */
  floatProfit: number | null;
  /** 距离目标收益额还差多少（元，负数=已超过） */
  diffTarget: number | null;
  /** 现价与不亏价的价差（元/股，正数=还差，负数=已越过） */
  diffBreakeven: number | null;
  /** 距不亏价百分比：(现价-不亏价)/不亏价×100，保留 2 位；无现价为 null */
  distBreakevenPct: number | null;
  /** 距目标价百分比：(现价-目标价)/目标价×100，保留 2 位；无现价/无目标为 null */
  distTargetPct: number | null;
  /** 距首腿价百分比：(现价-首腿价)/首腿价×100，保留 2 位；无现价/无首腿为 null */
  distOpenPct: number | null;
  /** 行情不可用原因（ok/stale/non_session/failed/not_applicable），前端 title 展示 */
  quoteReason: DoTQuoteReason;
  /** 行情时间（YYYY-MM-DD HH:mm:ss） */
  quoteTime: string | null;
}

/** 父行行情快照：现价/涨跌幅/是否过期，便于前端高亮与 title 说明 */
export interface DoTEntryQuoteSnapshot {
  currentPrice: number | null;
  changePct: number | null;
  priceDirection: 'up' | 'down' | 'flat' | null;
  stale: boolean;
  reason: DoTQuoteReason;
  quoteTime: string | null;
}

/**
 * 父行聚合附加字段（按 stockCode 聚合 RECORD）。
 * 单笔股票不聚合：isGroup=false、children 为空，标量字段直接沿用该笔，保持旧口径。
 */
export interface DoTEntryGroup {
  isGroup?: boolean;
  /** 子行笔数（单笔为 1） */
  childCount?: number;
  /** 子行明细（openTime 正序，仅多笔父行返回） */
  children?: DoTEntryItem[];
  /** 数量合计（各子行首腿数量之和） */
  totalQty?: number;
  /** 父行关键价格所代表的子行 id（前端高亮用） */
  selectedChildId?: number | null;
  /** 多状态摘要（如「待回买 2 · 已完成 1」），单一状态为 null */
  statusSummary?: string | null;
  /** 多方向摘要（如「反T 2 · 正T 1」），单方向为 null */
  directionSummary?: string | null;
  /** 条件单聚合文案：已挂 / 2/3 已挂 / 未挂 */
  conditionOrderSummary?: string | null;
  /** 已进入目标区的未完成子行数（父行汇总用；与 childCount 同口径） */
  targetReachedCount?: number;
  /** 父行行情快照（与子行同股同源） */
  quote?: DoTEntryQuoteSnapshot | null;
}

/** 批量删除的单条标识（类型 + 主键） */
export interface DoTEntryKey {
  entryType: 'RECORD' | 'WATCH';
  id: number;
}

/** 排序字段白名单（默认最近活动时间倒序） */
const SORT_FIELDS = ['updatedAt', 'stockCode', 'status', 'openPrice'] as const;
type EntrySortField = (typeof SORT_FIELDS)[number];

function readEntryType(value: unknown): DoTEntryType {
  const text = String(value ?? '').trim().toUpperCase();
  if (!text) return DOT_ENTRY_TYPE.ALL;
  if (!Object.values(DOT_ENTRY_TYPE).includes(text as DoTEntryType)) {
    throw new DoTError(1001, 'entryType 仅支持 ALL / RECORD / WATCH');
  }
  return text as DoTEntryType;
}

function readStatus(value: unknown, entryType: DoTEntryType): DoTEntryStatus | null {
  const text = String(value ?? '').trim().toUpperCase();
  if (!text) return null;
  if (!Object.values(DOT_ENTRY_STATUS).includes(text as DoTEntryStatus)) {
    throw new DoTError(1001, 'status 参数无效');
  }
  const status = text as DoTEntryStatus;
  if (entryType !== DOT_ENTRY_TYPE.ALL
    && !DOT_ENTRY_STATUS_BY_TYPE[entryType].includes(status)) {
    throw new DoTError(1001, `${entryType} 不支持状态 ${status}`);
  }
  return status;
}

/** 归一化关键词，去掉 LIKE 通配符，避免用户输入扩大匹配范围 */
function readKeyword(value: unknown): string {
  return String(value ?? '').trim().replace(/[%_]/g, '').slice(0, 32);
}

/** RECORD 的库内状态 → 统一状态 */
function recordEntryStatus(status: string, direction: string): DoTEntryStatus {
  if (status === DOT_STATUS.OPEN || status === DOT_STATUS.PARTIAL) {
    return direction === DOT_DIRECTION.BUY_FIRST
      ? DOT_ENTRY_STATUS.PENDING_SELL
      : DOT_ENTRY_STATUS.PENDING_BUY;
  }
  if (status === DOT_STATUS.FILLED) return DOT_ENTRY_STATUS.FILLED;
  if (status === DOT_STATUS.ABANDONED) return DOT_ENTRY_STATUS.ABANDONED;
  return DOT_ENTRY_STATUS.EXPIRED;
}

export class DoTEntryService {
  /** 统一列表（服务端分页；两类记录归并后按「最近活动时间」倒序） */
  async listEntries(userId: number, query: DoTEntryQuery) {
    const entryType = readEntryType(query.entryType);
    const status = readStatus(query.status, entryType);
    const keyword = readKeyword(query.keyword);
    const stockCode = String(query.stockCode ?? '').trim();
    assertDateKey(query.dateFrom, 'dateFrom');
    assertDateKey(query.dateTo, 'dateTo');

    const page = Math.max(1, Math.trunc(num(query.page, 1)));
    const pageSizeRaw = Math.trunc(num(query.pageSize, 20));
    if (pageSizeRaw <= 0 || pageSizeRaw > 100) {
      throw new DoTError(1001, 'pageSize 需在 1-100 之间');
    }
    const pageSize = pageSizeRaw;

    const conditionOrderStatus = query.conditionOrderStatus
      ? String(query.conditionOrderStatus).toUpperCase()
      : '';
    if (conditionOrderStatus
      && !Object.values(DOT_CONDITION_ORDER_STATUS).includes(conditionOrderStatus as DoTConditionOrderStatus)) {
      throw new DoTError(1001, 'conditionOrderStatus 参数无效');
    }

    const sortField: EntrySortField = SORT_FIELDS.includes(query.sortField as EntrySortField)
      ? (query.sortField as EntrySortField)
      : 'updatedAt';
    const ascOrder = query.sortOrder === 'asc';

    const now = new Date();
    const db = getDb();
    const [holdingCodes, todayCodes, activeRecordCodes] = await Promise.all([
      this.holdingCodes(userId),
      this.todayRecordCodes(userId),
      this.activeRecordCodes(userId),
    ]);

    const records: DoTEntryItem[] = [];
    const watches: DoTEntryItem[] = [];
    /** 浮盈所需累计字段（按记录 id 缓存，行情取回后统一计算） */
    const recordFinance = new Map<number, DoTFloatProfitInput>();

    // 记录侧：状态为 MONITORING 时不可能命中任何做T 记录，直接跳过查询
    const wantRecords = entryType !== DOT_ENTRY_TYPE.WATCH
      && status !== DOT_ENTRY_STATUS.MONITORING;

    if (wantRecords) {
      const conditions: any[] = [
        eq(intradayTRecords.userId, userId),
        isNull(intradayTRecords.deletedAt),
        stockCode ? eq(intradayTRecords.stockCode, stockCode) : undefined,
        conditionOrderStatus
          ? eq(intradayTRecords.conditionOrderStatus, conditionOrderStatus)
          : undefined,
        query.dateFrom ? gte(intradayTRecords.tradeDate, dateKeyToDayStart(query.dateFrom)) : undefined,
        query.dateTo ? lte(intradayTRecords.tradeDate, dateKeyToDayEnd(query.dateTo)) : undefined,
        keyword
          ? or(
            like(intradayTRecords.stockCode, `%${keyword}%`),
            like(intradayTRecords.stockName, `%${keyword}%`),
          )
          : undefined,
      ];

      // 状态筛选不在这里下推：先取满足其余筛选条件的记录，再逐笔按状态过滤
      // （列表已改为逐笔一行，状态就是该行自己的状态）。

      const rows = await db
        .select({
          id: intradayTRecords.id,
          uuid: intradayTRecords.uuid,
          stockCode: intradayTRecords.stockCode,
          stockName: intradayTRecords.stockName,
          direction: intradayTRecords.direction,
          status: intradayTRecords.status,
          openPrice: intradayTRecords.openPrice,
          breakevenClosePrice: intradayTRecords.breakevenClosePrice,
          targetClosePrice: intradayTRecords.targetClosePrice,
          conditionOrderStatus: intradayTRecords.conditionOrderStatus,
          note: intradayTRecords.note,
          openTime: intradayTRecords.openTime,
          updatedAt: intradayTRecords.updatedAt,
          // 浮盈只依赖这些累计字段；不做 join，一并投影避免二次查询
          securityType: intradayTRecords.securityType,
          openQty: intradayTRecords.openQty,
          closeQty: intradayTRecords.closeQty,
          openAmount: intradayTRecords.openAmount,
          openFeeCommission: intradayTRecords.openFeeCommission,
          openFeeStamp: intradayTRecords.openFeeStamp,
          openFeeTransfer: intradayTRecords.openFeeTransfer,
          openFeeOther: intradayTRecords.openFeeOther,
          closeAmount: intradayTRecords.closeAmount,
          closeFee: intradayTRecords.closeFee,
          targetAmount: intradayTRecords.targetAmount,
        })
        .from(intradayTRecords)
        .where(and(...conditions));

      // 浮盈所需累计字段先缓存，等行情取回后再统一计算（避免在循环里提前算价）
      for (const row of rows) {
        const unified = recordEntryStatus(row.status, row.direction);
        recordFinance.set(row.id, {
          direction: row.direction,
          securityType: row.securityType,
          openAmount: num(row.openAmount),
          openFeeTotal: num(row.openFeeCommission) + num(row.openFeeStamp)
            + num(row.openFeeTransfer) + num(row.openFeeOther),
          closeAmount: num(row.closeAmount),
          closeFee: num(row.closeFee),
          openQty: num(row.openQty),
          closeQty: num(row.closeQty),
          targetAmount: nullableNum(row.targetAmount),
          breakevenClosePrice: nullableNum(row.breakevenClosePrice),
        });
        records.push({
          entryType: 'RECORD',
          id: row.id,
          recordUuid: row.uuid,
          watchId: null,
          stockCode: row.stockCode,
          stockName: row.stockName,
          status: unified,
          statusLabel: DOT_ENTRY_STATUS_LABEL[unified],
          direction: row.direction,
          openPrice: num(row.openPrice),
          breakevenClosePrice: num(row.breakevenClosePrice),
          targetClosePrice: num(row.targetClosePrice),
          conditionOrderStatus: row.conditionOrderStatus as DoTConditionOrderStatus,
          monitorStartAt: null,
          monitorEndAt: null,
          remainingText: null,
          monitorDuration: null,
          targetPrice: null,
          note: row.note ? String(row.note).slice(0, 60) : null,
          updatedAt: formatLocalDateTime(row.updatedAt),
          inHolding: holdingCodes.has(row.stockCode),
          hasTodayRecord: todayCodes.has(row.stockCode),
          openTime: formatLocalDateTime(row.openTime),
          openQty: num(row.openQty),
          currentPrice: null,
          priceDirection: null,
          changePct: null,
          fetchIntervalSec: null,
          divergence: null,
          floatProfit: null,
          diffTarget: null,
          diffBreakeven: null,
          distBreakevenPct: null,
          distTargetPct: null,
          distOpenPct: null,
          // 未完成行稍后由行情服务覆盖；已完成/已结束保持 not_applicable
          quoteReason: 'not_applicable',
          quoteTime: null,
        });
      }
    }

    // 监听侧：状态为 RECORD 语义（待回买/待回卖/已完成/已结束）时不可能命中监听行；
    // 条件单是记录独有字段，带该筛选时监听行一律不参与（避免「筛已挂条件单」却混入监听股票）
    const wantWatches = entryType !== DOT_ENTRY_TYPE.RECORD
      && !conditionOrderStatus
      && status !== DOT_ENTRY_STATUS.PENDING_BUY
      && status !== DOT_ENTRY_STATUS.PENDING_SELL
      && status !== DOT_ENTRY_STATUS.FILLED
      && status !== DOT_ENTRY_STATUS.ABANDONED;

    if (wantWatches) {
      const conditions: any[] = [
        eq(doTWatchStocks.userId, userId),
        isNull(doTWatchStocks.deletedAt),
        stockCode ? eq(doTWatchStocks.stockCode, stockCode) : undefined,
        query.dateFrom ? gte(doTWatchStocks.monitorStartAt, dateKeyToDayStart(query.dateFrom)) : undefined,
        query.dateTo ? lte(doTWatchStocks.monitorStartAt, dateKeyToDayEnd(query.dateTo)) : undefined,
        keyword
          ? or(
            like(doTWatchStocks.stockCode, `%${keyword}%`),
            like(doTWatchStocks.stockName, `%${keyword}%`),
          )
          : undefined,
      ];

      // 状态（监控中/已过期）在 JS 侧按 end_at 判定：
      // DATETIME 列的驱动时区换算与 drizzle 对 raw sql Date 参数的本地字符串化不一致，
      // 在 SQL 侧比较会有数小时偏差（会把当天 15:00 的文件误判为已过期）。
      const rows = await db
        .select({
          id: doTWatchStocks.id,
          stockCode: doTWatchStocks.stockCode,
          stockName: doTWatchStocks.stockName,
          monitorDuration: doTWatchStocks.monitorDuration,
          monitorStartAt: doTWatchStocks.monitorStartAt,
          monitorEndAt: doTWatchStocks.monitorEndAt,
          monitorStatus: doTWatchStocks.monitorStatus,
          targetPrice: doTWatchStocks.targetPrice,
          note: doTWatchStocks.note,
          updatedAt: doTWatchStocks.updatedAt,
        })
        .from(doTWatchStocks)
        .where(and(...conditions));

      const watchRows = rows.filter((row) => {
        const endAt = row.monitorEndAt instanceof Date
          ? row.monitorEndAt
          : new Date(String(row.monitorEndAt));
        const expired = row.monitorStatus === DOT_WATCH_STATUS.EXPIRED
          || endAt.getTime() <= now.getTime();
        // 监听行归属拆分：只有「正在做T还没结束」的股票留在本页，其余监听归关注股票页
        if (!activeRecordCodes.has(row.stockCode)) return false;
        if (status === DOT_ENTRY_STATUS.MONITORING) return !expired;
        if (status === DOT_ENTRY_STATUS.EXPIRED) return expired;
        return true;
      });

      // 惰性过期回写（并发安全：带 status='ACTIVE' 条件，重复请求只有第一个生效；
      // 过期判定始终以 monitor_end_at 为准，回写失败/滞后不会影响列表与 P1 过滤结果）
      const staleIds = watchRows
        .filter((row) => row.monitorStatus === DOT_WATCH_STATUS.ACTIVE
          && (row.monitorEndAt instanceof Date
            ? row.monitorEndAt.getTime()
            : new Date(String(row.monitorEndAt)).getTime()) <= now.getTime())
        .map((row) => row.id);
      if (staleIds.length > 0) {
        await db.update(doTWatchStocks)
          .set({ monitorStatus: DOT_WATCH_STATUS.EXPIRED })
          .where(and(
            inArray(doTWatchStocks.id, staleIds),
            eq(doTWatchStocks.monitorStatus, DOT_WATCH_STATUS.ACTIVE),
          ));
      }

      for (const row of watchRows) {
        const endAt = row.monitorEndAt instanceof Date
          ? row.monitorEndAt
          : new Date(String(row.monitorEndAt));
        const expired = row.monitorStatus === DOT_WATCH_STATUS.EXPIRED
          || endAt.getTime() <= now.getTime();
        const unified: DoTEntryStatus = expired
          ? DOT_ENTRY_STATUS.EXPIRED
          : DOT_ENTRY_STATUS.MONITORING;
        watches.push({
          entryType: 'WATCH',
          id: row.id,
          recordUuid: null,
          watchId: row.id,
          stockCode: row.stockCode,
          stockName: row.stockName,
          status: unified,
          statusLabel: DOT_ENTRY_STATUS_LABEL[unified],
          direction: null,
          openPrice: null,
          breakevenClosePrice: null,
          targetClosePrice: null,
          conditionOrderStatus: null,
          monitorStartAt: formatLocalDateTime(row.monitorStartAt),
          monitorEndAt: formatLocalDateTime(endAt),
          remainingText: formatRemainingText(endAt, now),
          monitorDuration: row.monitorDuration,
          targetPrice: nullableNum(row.targetPrice),
          note: row.note ?? null,
          updatedAt: formatLocalDateTime(row.updatedAt),
          inHolding: holdingCodes.has(row.stockCode),
          hasTodayRecord: todayCodes.has(row.stockCode),
          openTime: null,
          openQty: null,
          currentPrice: null,
          priceDirection: null,
          changePct: null,
          fetchIntervalSec: null,
          divergence: null,
          floatProfit: null,
          diffTarget: null,
          diffBreakeven: null,
          distBreakevenPct: null,
          distTargetPct: null,
          distOpenPct: null,
          // 未完成行稍后由行情服务覆盖；已完成/已结束保持 not_applicable
          quoteReason: 'not_applicable',
          quoteTime: null,
        });
      }
    }

    // 实时行情与浮盈：只对「未完成 RECORD（待回买/待回卖）」与「监控中的监听行」取价；
    // 交易时段内经 quoteScheduler 批量取价，非交易时段零请求（reason=non_session），
    // stale（>90s 未更新）同样置 null 并给出原因，前端统一显示「-」+ title 说明。
    const isPendingRecord = (item: DoTEntryItem) =>
      item.status === DOT_ENTRY_STATUS.PENDING_BUY || item.status === DOT_ENTRY_STATUS.PENDING_SELL;
    const pendingRecords = records.filter(isPendingRecord);
    const pendingWatches = watches.filter((item) => item.status === DOT_ENTRY_STATUS.MONITORING);
    const quoteCodes = [...new Set([...pendingRecords, ...pendingWatches].map((item) => item.stockCode))];

    const quoteMap = await doTQuoteService.getListQuotes(
      quoteCodes,
      new Set(pendingRecords.map((item) => item.stockCode)),
      now,
    );
    const feeParams = pendingRecords.length > 0 ? (await loadDoTConfig()).fee : null;

    for (const item of [...records, ...watches]) {
      if (!isPendingRecord(item) && item.status !== DOT_ENTRY_STATUS.MONITORING) continue;
      const quote = quoteMap.get(item.stockCode);
      if (!quote) {
        item.quoteReason = 'failed';
        continue;
      }
      item.currentPrice = quote.currentPrice;
      item.priceDirection = quote.priceDirection;
      item.changePct = quote.changePct;
      item.fetchIntervalSec = quote.fetchIntervalSec;
      item.divergence = quote.divergence;
      item.quoteReason = quote.reason;
      item.quoteTime = quote.quoteTime;

      // 浮盈仅对做T 记录有意义（监听行没有首腿现金流）
      if (item.entryType === 'RECORD' && feeParams) {
        const finance = recordFinance.get(item.id);
        if (finance) {
          const fp = calcFloatProfit(finance, quote.currentPrice, feeParams);
          item.floatProfit = fp.floatProfit;
          item.diffTarget = fp.diffTarget;
          item.diffBreakeven = fp.diffBreakeven;
        }
      }
      // 三组距离统一在后端算（前端只格式化），避免与浮盈口径分叉；无现价时全部为 null → 前端显示「-」
      if (item.entryType === 'RECORD' && quote.currentPrice != null) {
        item.distBreakevenPct = distancePct(quote.currentPrice, item.breakevenClosePrice);
        item.distTargetPct = distancePct(quote.currentPrice, item.targetClosePrice);
        item.distOpenPct = distancePct(quote.currentPrice, item.openPrice);
      }
    }

    // RECORD 逐笔一行（不再按股票聚合成父子行）：
    // 之前同股多笔会合成一个父行，分页显示「共 1 条」，聊天里却说登记了 2 笔，
    // 用户根本看不出到底登记了几笔；现在每条记录就是一行，笔数与行数一致。
    // 聚合相关字段（isGroup/children/totalQty 等）保留为单行口径，前端无需分支渲染。
    const recordUnits: Array<DoTEntryItem & DoTEntryGroup> = records
      .filter((item) => status === null || item.status === status)
      .map((single) => ({
        ...single,
        isGroup: false,
        childCount: 1,
        children: [] as DoTEntryItem[],
        totalQty: single.openQty ?? 0,
        selectedChildId: single.id,
        statusSummary: null,
        directionSummary: null,
        conditionOrderSummary: null,
        quote: quoteSnapshot(single),
      }));

    // 归并排序：默认 updatedAt 倒序；同时间用 (entryType, id) 兜底，保证翻页稳定无重复
    const merged: Array<DoTEntryItem & DoTEntryGroup> = [...recordUnits, ...watches];
    merged.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'stockCode') {
        cmp = a.stockCode.localeCompare(b.stockCode);
      } else if (sortField === 'status') {
        cmp = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
      } else if (sortField === 'openPrice') {
        const av = a.openPrice;
        const bv = b.openPrice;
        if (av === null && bv === null) cmp = 0;
        else if (av === null) cmp = 1;
        else if (bv === null) cmp = -1;
        else cmp = av - bv;
      } else {
        cmp = toTime(a.updatedAt) - toTime(b.updatedAt);
      }
      if (cmp === 0) cmp = a.entryType.localeCompare(b.entryType) || a.id - b.id;
      return ascOrder ? cmp : -cmp;
    });

    // 服务端按父行分页（total = 去重后的股票/监听行数），页内子行全量返回
    const total = merged.length;
    const start = (page - 1) * pageSize;
    return {
      list: merged.slice(start, start + pageSize),
      total,
      page,
      pageSize,
    };
  }

  /**
   * 批量删除（软删；两类混合，整批事务）
   *
   * 入参：`{ items: [{ entryType: 'RECORD'|'WATCH', id }] }`（≤100，去重）
   * 任一条不存在 / 不属于当前用户 / 已被删除 → 整批回滚，details.missingIds 返回缺失项。
   *
   * 状态规则：
   *   - 允许删除 OPEN/PARTIAL（待回买/待回卖）记录：用户可能录错或已私下处理，
   *     强制先「结束」反而会留下一条无法再从列表删除的 ABANDONED 记录；
   *     删除后不再出现在待办，前端确认框有二次提示。
   *   - 监听股票（含已过期）直接可删（软删，重新添加会恢复原行）。
   *   - 只软删主表：成交明细（intraday_t_fills）与条件单流水（intraday_t_condition_logs）保留，
   *     与单条删除 `/records/:id` 的处理口径一致，不做物理删除。
   *
   * 并发：事务内先 `SELECT ... FOR UPDATE` 锁定两类目标行，再判定 missing；
   * 若同一行被并发删除，第二个事务会看到 deleted_at 非空并整批回滚。
   */
  async batchRemove(userId: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const rawItems = payload.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new DoTError(1001, '请选择要删除的条目');
    }
    if (rawItems.length > 100) {
      throw new DoTError(1001, '单次最多删除 100 条');
    }

    const items: DoTEntryKey[] = [];
    for (const raw of rawItems as any[]) {
      const entryType = String(raw?.entryType ?? '').trim().toUpperCase();
      if (entryType !== 'RECORD' && entryType !== 'WATCH') {
        throw new DoTError(1001, 'items 的 entryType 仅支持 RECORD / WATCH');
      }
      const id = Number(raw?.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw new DoTError(1001, 'items 的 id 需为正整数');
      }
      items.push({ entryType, id });
    }

    // 去重（同一类型 + id 重复提交不会重复删/误报 missing）
    const uniqueMap = new Map<string, DoTEntryKey>();
    for (const item of items) uniqueMap.set(`${item.entryType}:${item.id}`, item);
    const uniqueItems = [...uniqueMap.values()];
    const recordIds = uniqueItems.filter((item) => item.entryType === 'RECORD').map((item) => item.id);
    const watchIds = uniqueItems.filter((item) => item.entryType === 'WATCH').map((item) => item.id);

    const db = getDb();
    return db.transaction(async (tx) => {
      const recordRows = recordIds.length > 0
        ? await tx.select({
          id: intradayTRecords.id,
          stockCode: intradayTRecords.stockCode,
          tradeDate: intradayTRecords.tradeDate,
        })
          .from(intradayTRecords)
          .where(and(
            eq(intradayTRecords.userId, userId),
            inArray(intradayTRecords.id, recordIds),
            isNull(intradayTRecords.deletedAt),
          ))
          .for('update')
        : [];
      const watchRows = watchIds.length > 0
        ? await tx.select({ id: doTWatchStocks.id })
          .from(doTWatchStocks)
          .where(and(
            eq(doTWatchStocks.userId, userId),
            inArray(doTWatchStocks.id, watchIds),
            isNull(doTWatchStocks.deletedAt),
          ))
          .for('update')
        : [];

      const foundRecords = new Set(recordRows.map((row) => row.id));
      const foundWatches = new Set(watchRows.map((row) => row.id));
      const missingIds = uniqueItems.filter((item) => (item.entryType === 'RECORD'
        ? !foundRecords.has(item.id)
        : !foundWatches.has(item.id)));
      if (missingIds.length > 0) {
        throw new DoTError(1005, '部分条目不存在或无权限，整批已回滚', { missingIds });
      }

      const now = new Date();
      if (recordIds.length > 0) {
        await tx.update(intradayTRecords)
          .set({ deletedAt: now, deletedBy: userId, updatedAt: now })
          .where(and(
            eq(intradayTRecords.userId, userId),
            inArray(intradayTRecords.id, recordIds),
            isNull(intradayTRecords.deletedAt),
          ));
      }
      if (watchIds.length > 0) {
        await tx.update(doTWatchStocks)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(
            eq(doTWatchStocks.userId, userId),
            inArray(doTWatchStocks.id, watchIds),
            isNull(doTWatchStocks.deletedAt),
          ));
      }

      // 受影响的对账键（股票 + 交易日）：调用方据此重跑对账，避免删除后还停在「已解决」
      const affectedMap = new Map<string, { stockCode: string; tradeDate: string }>();
      for (const row of recordRows) {
        const stockCode = String(row.stockCode ?? '');
        const tradeDate = toDateKey(row.tradeDate);
        if (!stockCode || !tradeDate) continue;
        affectedMap.set(`${stockCode}:${tradeDate}`, { stockCode, tradeDate });
      }

      return {
        deleted: { records: recordIds.length, watches: watchIds.length },
        total: uniqueItems.length,
        affected: [...affectedMap.values()],
      };
    });
  }

  /** 当前持仓股票集合（quantity>0 且未软删） */
  private async holdingCodes(userId: number): Promise<Set<string>> {
    const db = getDb();
    const rows = await db
      .select({ stockCode: stockPool.stockCode })
      .from(stockPool)
      .where(and(
        eq(stockPool.userId, userId),
        isNull(stockPool.deletedAt),
        sql`${stockPool.quantity} > 0`,
      ));
    return new Set(rows.map((row) => row.stockCode));
  }

  /**
   * 存在未完成做T 记录（OPEN/PARTIAL）的股票集合。
   * 统一列表的监听行只保留这些股票：做T 记录结束/放弃后，对应监听行自动移出本页。
   */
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

  /** 当日已有做T 记录的股票集合（自然日口径） */
  private async todayRecordCodes(userId: number): Promise<Set<string>> {
    const todayKey = (formatLocalDateTime(new Date()) ?? '').slice(0, 10);
    if (!todayKey) return new Set();
    const db = getDb();
    const rows = await db
      .select({ stockCode: intradayTRecords.stockCode })
      .from(intradayTRecords)
      .where(and(
        eq(intradayTRecords.userId, userId),
        isNull(intradayTRecords.deletedAt),
        gte(intradayTRecords.tradeDate, dateKeyToDayStart(todayKey)),
        lte(intradayTRecords.tradeDate, dateKeyToDayEnd(todayKey)),
      ));
    return new Set(rows.map((row) => row.stockCode));
  }
}

export const doTEntryService = new DoTEntryService();
