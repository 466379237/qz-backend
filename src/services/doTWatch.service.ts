import { and, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { doTWatchStocks, intradayTRecords, stockPool } from '../db/schema.js';
import { isValidStockName, stockLookupService } from '../modules/data-fetch/providers/stockLookup.provider.js';
import { loadDoTConfig } from './doTConfig.service.js';
import { doTQuoteService } from './doTQuote.service.js';
import type { DoTQuoteReason } from './doTQuote.service.js';
import { DOT_STATUS, DOT_WATCH_STATUS } from '../constants/doTParams.js';
import type { DoTMonitorDuration, DoTWatchStatus } from '../constants/doTParams.js';
import {
  DoTError,
  dateKeyToDayEnd,
  dateKeyToDayStart,
  formatLocalDateTime,
  isDuplicateKeyError,
  nullableNum,
} from '../utils/doTCommon.js';
import { computeMonitorWindow, formatRemainingText, isMonitorDuration } from '../utils/doTWatchWindow.js';
import { roundTo } from '../modules/data-analysis/providers/business/doT.provider.js';

/**
 * 做T 监听名单服务（「准备做T」的股票即使没有做T 记录也纳入监听池）
 *
 * 监听优先级（数值越小越高，P0 阶段只落数据不实际拉行情）：
 *   1. 已有做T 记录（OPEN/PARTIAL）
 *   2. 做T 监听名单（本表，P1 调度器的候选集合）
 *   3. 自选 / 板块（P2）
 *
 * 监听时段（方案 v1.5）：添加/续期时必须选档位（DAY/WEEK/MONTH），到期后不再进入 P1。
 *
 * 幂等口径（取舍）：
 *   - 重复添加同一代码（行未软删）→ 返回已存在记录并标记 duplicated=true（不报错），
 *     且不覆盖备注/目标价/时长（避免误改用户已维护的内容）；
 *   - 软删后重新添加 → 恢复原行（deleted_at=NULL 并按本次档位重置时段），不新增行，
 *     避免唯一键 (user_id, stock_code) 冲突，同时保留 created_at 历史。
 */
export interface DoTWatchItem {
  id: number;
  stockCode: string;
  stockName: string;
  note: string | null;
  targetPrice: number | null;
  monitorDuration: DoTMonitorDuration;
  monitorStartAt: string;
  monitorEndAt: string;
  /** 剩余时间文案（已过期时为「已过期」） */
  remainingText: string;
  status: DoTWatchStatus;
  /** 今日是否已有做T 记录（自然日口径，非交易日恒为 false） */
  hasTodayRecord: boolean;
  /** 是否在当前持仓（前端用于「非持仓」标签） */
  inHolding: boolean;
  /** 是否存在未完成做T 记录（OPEN/PARTIAL）：为 true 时监听行归「日内做T」页，否则归「关注股票」页 */
  hasActiveRecord: boolean;
  /* ---------- 实时行情（仅 withQuote=true 时回填，与做T列表同源） ---------- */
  currentPrice: number | null;
  priceDirection: 'up' | 'down' | 'flat' | null;
  changePct: number | null;
  fetchIntervalSec: number | null;
  divergence: 'top' | 'bottom' | null;
  quoteReason: DoTQuoteReason;
  quoteTime: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export type DoTWatchStatusFilter = 'active' | 'expired' | 'all';

/** 读取可选的文本字段：空串统一成 null，超长截断 */
function readText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, max);
}

/** 读取可选价格：undefined 表示「不修改」，null/空串表示「清空」；返回 DECIMAL(10,3) 口径字符串 */
function readPrice(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new DoTError(1001, '目标买入价需为正数');
  }
  return roundTo(n, 3).toFixed(3);
}

/** 读取并校验监听档位（添加/续期必填） */
function readDuration(value: unknown, label = '监听时长'): DoTMonitorDuration {
  if (!isMonitorDuration(value)) {
    throw new DoTError(1001, `${label}需为 DAY / WEEK / MONTH（1天 / 1周 / 1个月）`);
  }
  return value;
}

/** 统一状态筛选参数（默认只返回有效名单） */
function readStatusFilter(value: unknown): DoTWatchStatusFilter {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return 'active';
  if (text === 'active' || text === 'expired' || text === 'all') return text;
  throw new DoTError(1001, 'status 仅支持 active / expired / all');
}

interface FormatContext {
  now: Date;
  todayCodes: Set<string>;
  holdingCodes: Set<string>;
  /** 存在未完成做T 记录的股票集合 */
  activeRecordCodes: Set<string>;
}

/** DATETIME 列可能是 Date 或字符串（驱动差异），统一转 Date */
function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

/** 监听起点比较的秒级舍入容差（DATETIME 仅秒精度，创建时刻可能被进位到下一秒） */
const START_BOUNDARY_GRACE_MS = 1_000;

function formatItem(row: any, ctx: FormatContext): DoTWatchItem {
  const endAt = toDate(row.monitorEndAt);
  const expired = row.monitorStatus === DOT_WATCH_STATUS.EXPIRED || endAt.getTime() <= ctx.now.getTime();
  return {
    id: row.id,
    stockCode: row.stockCode,
    stockName: row.stockName,
    note: row.note ?? null,
    targetPrice: nullableNum(row.targetPrice),
    monitorDuration: row.monitorDuration,
    monitorStartAt: formatLocalDateTime(row.monitorStartAt) ?? '',
    monitorEndAt: formatLocalDateTime(endAt) ?? '',
    remainingText: formatRemainingText(endAt, ctx.now),
    status: expired ? DOT_WATCH_STATUS.EXPIRED : DOT_WATCH_STATUS.ACTIVE,
    hasTodayRecord: ctx.todayCodes.has(row.stockCode),
    inHolding: ctx.holdingCodes.has(row.stockCode),
    hasActiveRecord: ctx.activeRecordCodes.has(row.stockCode),
    // 行情默认空，由 list(withQuote=true) 统一回填
    currentPrice: null,
    priceDirection: null,
    changePct: null,
    fetchIntervalSec: null,
    divergence: null,
    quoteReason: 'not_applicable',
    quoteTime: null,
    createdAt: formatLocalDateTime(row.createdAt),
    updatedAt: formatLocalDateTime(row.updatedAt),
  };
}

export class DoTWatchService {
    /** 当日已有的做T 记录股票集合（自然日口径，与列表单日筛选一致） */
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

  /** 当前持仓股票集合（quantity>0 且未软删），用于前端「非持仓」标签 */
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
   * 监听行归属判定：有未完成做T → 留在「日内做T」页；否则 → 「关注股票」页。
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

  /** 查询一条有效（未软删）的名单记录 */
  private async findActive(userId: number, id: number) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(doTWatchStocks)
      .where(and(
        eq(doTWatchStocks.userId, userId),
        eq(doTWatchStocks.id, id),
        isNull(doTWatchStocks.deletedAt),
      ))
      .limit(1);
    return row ?? null;
  }

  /**
   * 惰性过期：把「已到期但仍标 ACTIVE」的行回写为 EXPIRED。
   *
   * 并发安全做法：只 UPDATE `monitor_status='ACTIVE'` 的行（带状态条件），
   * 两个请求同时读到同一批 id 时，只有一个会真正改到行（另一个影响 0 行），
   * 且该列只是冗余展示字段——是否过期始终以 `monitor_end_at` 与当前时间比较，
   * 回写失败/滞后都不会让过期股票重新进入 P1 轮询。
   */
  private async expireRows(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    const db = getDb();
    await db.update(doTWatchStocks)
      .set({ monitorStatus: DOT_WATCH_STATUS.EXPIRED })
      .where(and(
        inArray(doTWatchStocks.id, ids),
        eq(doTWatchStocks.monitorStatus, DOT_WATCH_STATUS.ACTIVE),
      ));
  }

  private async buildContext(userId: number, now: Date): Promise<FormatContext> {
    const [todayCodes, holdingCodes, activeRecordCodes] = await Promise.all([
      this.todayRecordCodes(userId),
      this.holdingCodes(userId),
      this.activeRecordCodes(userId),
    ]);
    return { now, todayCodes, holdingCodes, activeRecordCodes };
  }

  /** 名单列表（含上限与过期统计，供前端展示 n/50 与「另有 m 已过期」） */
  async list(userId: number, statusQuery?: unknown, withQuote = false) {
    const filter = readStatusFilter(statusQuery);
    const cfg = await loadDoTConfig();
    const now = new Date();
    const db = getDb();
    const rows = await db
      .select()
      .from(doTWatchStocks)
      .where(and(eq(doTWatchStocks.userId, userId), isNull(doTWatchStocks.deletedAt)))
      .orderBy(desc(doTWatchStocks.updatedAt), desc(doTWatchStocks.id));

    // 惰性过期回写（读到已过期但状态仍是 ACTIVE 的行）
    const expiredIds = rows
      .filter((row) => row.monitorStatus === DOT_WATCH_STATUS.ACTIVE
        && toDate(row.monitorEndAt).getTime() <= now.getTime())
      .map((row) => row.id);
    await this.expireRows(expiredIds);

    const ctx = await this.buildContext(userId, now);
    const items = rows.map((row) => formatItem(row, ctx));

    // 关注股票页需要与做T页一致的实时行情：复用同一取价服务（非交易时段零请求）
    if (withQuote && items.length > 0) {
      const quoteMap = await doTQuoteService.getListQuotes(items.map((item) => item.stockCode));
      for (const item of items) {
        const quote = quoteMap.get(item.stockCode);
        if (!quote) continue;
        item.currentPrice = quote.currentPrice;
        item.priceDirection = quote.priceDirection;
        item.changePct = quote.changePct;
        item.fetchIntervalSec = quote.fetchIntervalSec;
        item.divergence = quote.divergence;
        item.quoteReason = quote.reason;
        item.quoteTime = quote.quoteTime;
      }
    }

    const active = items.filter((item) => item.status === DOT_WATCH_STATUS.ACTIVE);
    const expired = items.filter((item) => item.status === DOT_WATCH_STATUS.EXPIRED);
    const list = filter === 'active' ? active : filter === 'expired' ? expired : items;

    return {
      list,
      /** 有效（ACTIVE）条数：用于 n/50，过期不占额度 */
      total: active.length,
      expiredCount: expired.length,
      max: cfg.watch.max,
    };
  }

  /** 添加（必填时长；重复代码幂等返回；软删后恢复原行；超上限业务拒绝） */
  async add(userId: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const duration = readDuration(payload.monitorDuration);
    const code = String(payload.stockCode ?? '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new DoTError(1001, '股票代码需为 6 位数字');
    }

    // 名称缺失或被污染（纯数字/带交易所前缀/乱码）时，复用现有解析服务回填权威名称
    let stockName = String(payload.stockName ?? '').trim();
    if (!isValidStockName(stockName, code)) {
      const resolved = await stockLookupService.resolveNameByCode(code);
      if (!resolved) {
        throw new DoTError(1001, '股票代码不存在或无法解析名称，请检查后重试');
      }
      stockName = resolved;
    }

    const note = readText(payload.note, 128);
    const targetPrice = readPrice(payload.targetPrice);
    const cfg = await loadDoTConfig();
    const now = new Date();
    const window = computeMonitorWindow(duration, now, {
      closeTime: cfg.watch.closeTime,
      weekTradingDays: cfg.watch.weekTradingDays,
    });
    const db = getDb();
    const ctx = await this.buildContext(userId, now);

    const [existing] = await db
      .select()
      .from(doTWatchStocks)
      .where(and(eq(doTWatchStocks.userId, userId), eq(doTWatchStocks.stockCode, code)))
      .limit(1);

    if (existing) {
      const existingEnd = toDate(existing.monitorEndAt);
      const stillActive = existing.monitorStatus === DOT_WATCH_STATUS.ACTIVE
        && existingEnd.getTime() > now.getTime();
      if (!existing.deletedAt && stillActive) {
        // 重复添加：幂等返回原记录，不改动备注/目标价/时长（避免误覆盖用户已维护的内容）
        return { duplicated: true, item: formatItem(existing, ctx) };
      }
      // 软删 或 已过期：按本次档位重置窗口并恢复（过期行不计入额度，但恢复后是 ACTIVE，仍需校验上限）
      if ((await countActive(userId, now)) >= cfg.watch.max) {
        throw new DoTError(2001, `监听名单已达上限 ${cfg.watch.max} 只（已过期不计入），请先移除后再添加`);
      }
      await db.update(doTWatchStocks).set({
        stockName,
        note,
        targetPrice,
        monitorDuration: duration,
        monitorStartAt: window.startAt,
        monitorEndAt: window.endAt,
        monitorStatus: DOT_WATCH_STATUS.ACTIVE,
        deletedAt: null,
        updatedAt: now,
      }).where(eq(doTWatchStocks.id, existing.id));
      const restored = await this.findActive(userId, existing.id);
      return { duplicated: false, item: formatItem(restored, ctx) };
    }

    if ((await countActive(userId, now)) >= cfg.watch.max) {
      throw new DoTError(2001, `监听名单已达上限 ${cfg.watch.max} 只（已过期不计入），请先移除后再添加`);
    }

    try {
      const inserted = await db.insert(doTWatchStocks).values({
        userId,
        stockCode: code,
        stockName,
        note,
        targetPrice,
        monitorDuration: duration,
        monitorStartAt: window.startAt,
        monitorEndAt: window.endAt,
        monitorStatus: DOT_WATCH_STATUS.ACTIVE,
        createdAt: now,
        updatedAt: now,
      }).$returningId();
      const created = await this.findActive(userId, inserted[0]?.id as number);
      return { duplicated: false, item: formatItem(created, ctx) };
    } catch (error) {
      // 并发添加同一代码可能撞唯一键：按幂等返回已存在记录
      if (isDuplicateKeyError(error)) {
        const [row] = await db
          .select()
          .from(doTWatchStocks)
          .where(and(eq(doTWatchStocks.userId, userId), eq(doTWatchStocks.stockCode, code)))
          .limit(1);
        return { duplicated: true, item: formatItem(row, ctx) };
      }
      throw error;
    }
  }

  /** 改备注 / 目标买入价（未传的字段保持不变；时长只能通过续期修改） */
  async update(userId: number, id: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    if ('monitorDuration' in payload) {
      throw new DoTError(1001, '修改监听时长请使用续期接口');
    }
    const row = await this.findActive(userId, id);
    if (!row) throw new DoTError(1005, '监听记录不存在');

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if ('note' in payload) patch.note = readText(payload.note, 128);
    if ('targetPrice' in payload) patch.targetPrice = readPrice(payload.targetPrice);
    if (Object.keys(patch).length === 1) {
      throw new DoTError(1001, '没有需要修改的字段（可改备注或目标买入价）');
    }

    const db = getDb();
    await db.update(doTWatchStocks).set(patch).where(eq(doTWatchStocks.id, id));
    const updated = await this.findActive(userId, id);
    const ctx = await this.buildContext(userId, new Date());
    return { item: formatItem(updated, ctx) };
  }

  /** 续期：重置 start=now、按新档位重算 end，状态回 ACTIVE */
  async renew(userId: number, id: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const duration = readDuration(payload.monitorDuration);
    const row = await this.findActive(userId, id);
    if (!row) throw new DoTError(1005, '监听记录不存在');

    const cfg = await loadDoTConfig();
    const now = new Date();
    const wasActive = row.monitorStatus === DOT_WATCH_STATUS.ACTIVE
      && toDate(row.monitorEndAt).getTime() > now.getTime();
    // 过期行续期会重新占用一个名额：仍按「同时被盯住的数量」校验上限
    if (!wasActive && (await countActive(userId, now)) >= cfg.watch.max) {
      throw new DoTError(2001, `监听名单已达上限 ${cfg.watch.max} 只（已过期不计入），请先移除后再续期`);
    }

    const window = computeMonitorWindow(duration, now, {
      closeTime: cfg.watch.closeTime,
      weekTradingDays: cfg.watch.weekTradingDays,
    });
    const db = getDb();
    await db.update(doTWatchStocks).set({
      monitorDuration: duration,
      monitorStartAt: window.startAt,
      monitorEndAt: window.endAt,
      monitorStatus: DOT_WATCH_STATUS.ACTIVE,
      updatedAt: now,
    }).where(eq(doTWatchStocks.id, id));

    const renewed = await this.findActive(userId, id);
    const ctx = await this.buildContext(userId, now);
    return { item: formatItem(renewed, ctx) };
  }

  /** 软删除（重新添加时恢复同一行） */
  async remove(userId: number, id: number) {
    const row = await this.findActive(userId, id);
    if (!row) throw new DoTError(1005, '监听记录不存在');
    const now = new Date();
    const db = getDb();
    await db.update(doTWatchStocks).set({ deletedAt: now, updatedAt: now })
      .where(eq(doTWatchStocks.id, id));
    return { id, deletedAt: formatLocalDateTime(now) };
  }
}

/**
 * 有效名单条数（未软删 + ACTIVE + 未到期；过期不占 50 上限）
 *
 * 时间比较放在 JS 侧：DATETIME 列的读写按驱动时区换算，而 drizzle 对 raw sql 里的
 * Date 参数按本地时钟字符串化，两者在 SQL 侧比较会产生数小时偏差（曾导致「当天 15:00 到期」
 * 被误判为已过期）；读出的是 Date 对象，与 now 直接比较才是同一时间轴。
 */
async function countActive(userId: number, now: Date): Promise<number> {
  const db = getDb();
  const rows = await db
    .select({ status: doTWatchStocks.monitorStatus, end: doTWatchStocks.monitorEndAt })
    .from(doTWatchStocks)
    .where(and(eq(doTWatchStocks.userId, userId), isNull(doTWatchStocks.deletedAt)));
  return rows.filter((row) => row.status === DOT_WATCH_STATUS.ACTIVE
    && toDate(row.end).getTime() > now.getTime()).length;
}

export const doTWatchService = new DoTWatchService();

/**
 * 供 P1 调度器复用：按用户取「仍在监听时段内」的名单代码（瘦查询）。
 * 只返回 deleted_at IS NULL AND monitor_status='ACTIVE' AND start <= now AND end > now，
 * 与是否已有做T 记录无关；优先级排序由调用方按 DOT_WATCH_PRIORITY 处理。
 */
export async function listWatchStockCodes(userId: number): Promise<string[]> {
  const now = new Date();
  // DATETIME 秒级精度会把「创建时刻」四舍五入到下一秒（如 14:41:09.8 → 14:41:10），
  // 起点比较留 1s 容差，避免刚加入/刚恢复的监听在同一秒内被短暂漏掉
  const startGraceAt = now.getTime() + START_BOUNDARY_GRACE_MS;
  const db = getDb();
  const rows = await db
    .select({
      stockCode: doTWatchStocks.stockCode,
      status: doTWatchStocks.monitorStatus,
      startAt: doTWatchStocks.monitorStartAt,
      endAt: doTWatchStocks.monitorEndAt,
    })
    .from(doTWatchStocks)
    .where(and(eq(doTWatchStocks.userId, userId), isNull(doTWatchStocks.deletedAt)))
    .orderBy(desc(doTWatchStocks.updatedAt));
  return rows
    .filter((row) => row.status === DOT_WATCH_STATUS.ACTIVE
      && toDate(row.startAt).getTime() <= startGraceAt
      && toDate(row.endAt).getTime() > now.getTime())
    .map((row) => row.stockCode)
    .filter((code) => Boolean(code));
}
