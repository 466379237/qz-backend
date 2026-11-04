/**
 * 做T 记录列表「按股票聚合父子行」纯函数：
 * 状态/方向/条件单摘要、代表笔选择与三组距离计算都在这里，
 * 不依赖数据库，便于单测与复用（doTEntry.service.ts 只负责查询与组装）。
 */
import {
  DOT_CONDITION_ORDER_STATUS,
  DOT_DIRECTION,
  DOT_ENTRY_STATUS,
  DOT_ENTRY_STATUS_LABEL,
} from '../constants/doTParams.js';
import type { DoTEntryStatus } from '../constants/doTParams.js';
import type { DoTQuoteReason } from './doTQuote.service.js';
import type {
  DoTEntryGroup,
  DoTEntryItem,
  DoTEntryQuoteSnapshot,
} from './doTEntry.service.js';

/** 状态排序权重（与列表展示顺序一致） */
export const STATUS_ORDER: Record<DoTEntryStatus, number> = {
  PENDING_BUY: 0,
  PENDING_SELL: 1,
  MONITORING: 2,
  FILLED: 3,
  ABANDONED: 4,
  EXPIRED: 5,
};

/** 方向短标签（父行多方向摘要用，与前端 DOT_DIRECTION_META 短标签一致） */
const DIRECTION_SHORT_LABEL: Record<string, string> = {
  [DOT_DIRECTION.SELL_FIRST]: '反T',
  [DOT_DIRECTION.BUY_FIRST]: '正T',
};

/** 未完成（待回买/待回卖）：父行「离现价最近」只在未完成子行里挑 */
function isPendingEntry(item: DoTEntryItem): boolean {
  return item.status === DOT_ENTRY_STATUS.PENDING_BUY || item.status === DOT_ENTRY_STATUS.PENDING_SELL;
}

/** 距离百分比：保留 2 位小数（四舍五入），基准价缺失时返回 null，避免除零与「-0.00」 */
export function distancePct(price: number | null, base: number | null): number | null {
  if (price == null || base == null || !Number.isFinite(price) || base <= 0) return null;
  const pct = ((price - base) / base) * 100;
  if (!Number.isFinite(pct)) return null;
  const rounded = Math.round(pct * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 目标区判定：反T 回买价跌到目标价即进入；正T 回卖价涨到目标价即进入 */
function isTargetReached(item: DoTEntryItem): boolean {
  if (!isPendingEntry(item) || item.quoteReason !== 'ok') return false;
  if (item.currentPrice == null || item.targetClosePrice == null) return false;
  return item.direction === DOT_DIRECTION.SELL_FIRST
    ? item.currentPrice <= item.targetClosePrice
    : item.currentPrice >= item.targetClosePrice;
}

/** 子行 → 行情快照（stale 口径与列表一致：reason 非 ok 或现价为空即视为过期） */
export function quoteSnapshot(item: DoTEntryItem): DoTEntryQuoteSnapshot {
  return {
    currentPrice: item.quoteReason === 'ok' ? item.currentPrice : null,
    changePct: item.changePct,
    priceDirection: item.priceDirection,
    stale: item.quoteReason !== 'ok' || item.currentPrice === null,
    reason: item.quoteReason,
    quoteTime: item.quoteTime,
  };
}

/** 父行行情快照：优先取有现价的子行，否则取最有解释力的原因（stale > failed > non_session > not_applicable） */
const QUOTE_REASON_PRIORITY: Record<DoTQuoteReason, number> = {
  ok: 0,
  stale: 1,
  failed: 2,
  non_session: 3,
  not_applicable: 4,
};

function groupQuoteSnapshot(children: DoTEntryItem[]): DoTEntryQuoteSnapshot {
  const sorted = [...children].sort((a, b) => (
    QUOTE_REASON_PRIORITY[a.quoteReason] - QUOTE_REASON_PRIORITY[b.quoteReason]
  ));
  return quoteSnapshot(sorted[0]);
}

/**
 * 父行关键价格代表笔：
 *   - 有现价：在未完成子行里取「不亏价离现价最近」的一笔（即最可能先被触发的那笔）；
 *     并列时反T 取更高回买价（下跌先触发）、正T 取更低回卖价（上涨先触发）；再并列取先登记的。
 *   - 无现价（stale/非交易时段/取数失败）或无未完成子行：退化为最后登记的一笔（openTime 倒序）。
 */
function pickRepresentative(children: DoTEntryItem[]): DoTEntryItem {
  const latest = [...children].sort((a, b) => (
    openTimeSortKey(b.openTime) - openTimeSortKey(a.openTime) || b.id - a.id
  ))[0];
  const pending = children.filter(isPendingEntry);
  if (pending.length === 0) return latest;
  const currentPrice = groupQuoteSnapshot(pending).currentPrice;
  if (currentPrice === null) return latest;

  const priceOf = (item: DoTEntryItem) => item.breakevenClosePrice ?? item.openPrice ?? 0;
  let best = pending[0];
  let bestDist = Math.abs(currentPrice - priceOf(best));
  for (const child of pending.slice(1)) {
    const dist = Math.abs(currentPrice - priceOf(child));
    if (dist < bestDist - 1e-9) {
      best = child;
      bestDist = dist;
      continue;
    }
    if (Math.abs(dist - bestDist) <= 1e-9) {
      const prefer = child.direction === DOT_DIRECTION.SELL_FIRST
        ? priceOf(child) > priceOf(best)
        : priceOf(child) < priceOf(best);
      if (prefer) best = child;
    }
  }
  return best;
}

/** 聚合状态：待办优先（待回买 &lt; 待回卖 &lt; 已完成 &lt; 已结束），与排序权重一致 */
function aggregateStatusOf(children: DoTEntryItem[]): DoTEntryStatus {
  return children.reduce<DoTEntryStatus>((best, child) => (
    STATUS_ORDER[child.status] < STATUS_ORDER[best] ? child.status : best
  ), children[0].status);
}

/** 多状态摘要：只有出现两种及以上状态时才拼文案（单一状态交给状态标签展示） */
function statusSummaryOf(children: DoTEntryItem[]): string | null {
  const counts = new Map<DoTEntryStatus, number>();
  for (const child of children) counts.set(child.status, (counts.get(child.status) ?? 0) + 1);
  if (counts.size < 2) return null;
  return [...counts.entries()]
    .sort((a, b) => STATUS_ORDER[a[0]] - STATUS_ORDER[b[0]])
    .map(([status, count]) => `${DOT_ENTRY_STATUS_LABEL[status]} ${count}`)
    .join(' · ');
}

/** 多方向摘要：同一股票混合正/反T 时如「反T 2 · 正T 1」 */
function directionSummaryOf(children: DoTEntryItem[]): string | null {
  const counts = new Map<string, number>();
  for (const child of children) {
    if (!child.direction) continue;
    counts.set(child.direction, (counts.get(child.direction) ?? 0) + 1);
  }
  if (counts.size < 2) return null;
  return Object.entries(DIRECTION_SHORT_LABEL)
    .filter(([direction]) => counts.has(direction))
    .map(([direction, label]) => `${label} ${counts.get(direction)}`)
    .join(' · ');
}

/** 条件单聚合：全部已挂 / 部分已挂 / 全部未挂 */
function conditionOrderSummaryOf(children: DoTEntryItem[]): string {
  const placed = children.filter((child) => child.conditionOrderStatus === DOT_CONDITION_ORDER_STATUS.PLACED).length;
  if (placed === 0) return '未挂';
  if (placed === children.length) return '已挂';
  return `${placed}/${children.length} 已挂`;
}

/**
 * 首腿时间排序键：
 * 新口径下 open_time 固定为当天 00:00:00（只登记日期），与存量带时刻记录同一天混排时，
 * 若直接按时间戳比较会排到最前、看起来像「时间错位」，故零时记录按当天最后登记处理。
 */
export function openTimeSortKey(value: string | null): number {
  if (!value) return 0;
  const ts = toTime(value);
  return String(value).includes(' 00:00:00') ? ts + 86_399_999 : ts;
}

/**
 * 构建父行：子行按 openTime 正序；父行标量字段取代表笔，聚合字段独立计算。
 * 数量合计与浮盈合计按子行累加（浮盈任一子行缺失则整体为 null，避免「半截合计」误导）。
 */
export function buildRecordParent(children: DoTEntryItem[]): DoTEntryItem & DoTEntryGroup {
  const sorted = [...children].sort((a, b) => openTimeSortKey(a.openTime) - openTimeSortKey(b.openTime) || a.id - b.id);
  const selected = pickRepresentative(sorted);
  const status = aggregateStatusOf(sorted);
  const totalQty = sorted.reduce((sum, child) => sum + (child.openQty ?? 0), 0);
  const hasProfit = sorted.every((child) => child.floatProfit !== null);
  const floatProfit = hasProfit
    ? sorted.reduce((sum, child) => sum + (child.floatProfit ?? 0), 0)
    : null;
  const updatedAt = sorted.reduce<string | null>((latest, child) => (
    toTime(child.updatedAt) > toTime(latest) ? child.updatedAt : latest
  ), null);

  return {
    ...selected,
    status,
    statusLabel: DOT_ENTRY_STATUS_LABEL[status],
    openQty: totalQty,
    note: null,
    updatedAt,
    floatProfit,
    diffTarget: null,
    diffBreakeven: null,
    isGroup: true,
    childCount: sorted.length,
    children: sorted,
    totalQty,
    selectedChildId: selected.id,
    statusSummary: statusSummaryOf(sorted),
    directionSummary: directionSummaryOf(sorted),
    conditionOrderSummary: conditionOrderSummaryOf(sorted),
    targetReachedCount: sorted.filter(isTargetReached).length,
    quote: groupQuoteSnapshot(sorted),
  };
}

/** 本地时间字符串 → 毫秒时间戳，非法/空值按 0 处理（排序兜底） */
export function toTime(value: string | null): number {
  if (!value) return 0;
  const date = new Date(String(value).replace(' ', 'T'));
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}
