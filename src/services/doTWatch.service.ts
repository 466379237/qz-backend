import { and, desc, eq, gte, isNull, lte } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { doTWatchStocks, intradayTRecords } from '../db/schema.js';
import { isValidStockName, stockLookupService } from '../modules/data-fetch/providers/stockLookup.provider.js';
import { loadDoTConfig } from './doTConfig.service.js';
import {
  DoTError,
  dateKeyToDayEnd,
  dateKeyToDayStart,
  formatLocalDateTime,
  isDuplicateKeyError,
  nullableNum,
} from '../utils/doTCommon.js';
import { roundTo } from '../modules/data-analysis/providers/business/doT.provider.js';

/**
 * 做T 监听名单服务（「准备做T」的股票即使没有做T 记录也纳入监听池）
 *
 * 监听优先级（数值越小越高，P0 阶段只落数据不实际拉行情）：
 *   1. 已有做T 记录（OPEN/PARTIAL）
 *   2. 做T 监听名单（本表，P1 调度器的候选集合）
 *   3. 自选 / 板块（P2）
 *
 * 幂等口径（取舍）：
 *   - 重复添加同一代码 → 返回已存在记录并标记 duplicated=true（不报错），前端提示「已在名单中」；
 *   - 软删后重新添加 → 恢复原行（deleted_at=NULL 并刷新名称/备注/目标价），不新增行，
 *     避免唯一键 (user_id, stock_code) 冲突，同时保留 created_at 历史。
 */

/** 列表/新增返回项（瘦投影，不返回内部字段） */
export interface DoTWatchItem {
  id: number;
  stockCode: string;
  stockName: string;
  note: string | null;
  targetPrice: number | null;
  /** 今日是否已有做T 记录（自然日口径，非交易日恒为 false） */
  hasTodayRecord: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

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

function formatItem(row: any, hasTodayRecord: boolean): DoTWatchItem {
  return {
    id: row.id,
    stockCode: row.stockCode,
    stockName: row.stockName,
    note: row.note ?? null,
    targetPrice: nullableNum(row.targetPrice),
    hasTodayRecord,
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

  /** 名单列表（含上限，供前端展示 n/50） */
  async list(userId: number) {
    const db = getDb();
    const cfg = await loadDoTConfig();
    const rows = await db
      .select()
      .from(doTWatchStocks)
      .where(and(eq(doTWatchStocks.userId, userId), isNull(doTWatchStocks.deletedAt)))
      .orderBy(desc(doTWatchStocks.updatedAt), desc(doTWatchStocks.id));
    const todayCodes = await this.todayRecordCodes(userId);
    return {
      list: rows.map((row) => formatItem(row, todayCodes.has(row.stockCode))),
      total: rows.length,
      max: cfg.watch.max,
    };
  }

  /** 添加（重复代码幂等返回；软删后恢复原行；超上限业务拒绝） */
  async add(userId: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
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
    const db = getDb();
    const todayCodes = await this.todayRecordCodes(userId);

    const [existing] = await db
      .select()
      .from(doTWatchStocks)
      .where(and(eq(doTWatchStocks.userId, userId), eq(doTWatchStocks.stockCode, code)))
      .limit(1);

    if (existing) {
      if (!existing.deletedAt) {
        // 重复添加：幂等返回原记录，不改动备注/目标价（避免误覆盖用户已维护的内容）
        return { duplicated: true, item: formatItem(existing, todayCodes.has(code)) };
      }
      const now = new Date();
      await db.update(doTWatchStocks).set({
        stockName,
        note,
        targetPrice,
        deletedAt: null,
        updatedAt: now,
      }).where(eq(doTWatchStocks.id, existing.id));
      const restored = await this.findActive(userId, existing.id);
      return { duplicated: false, item: formatItem(restored, todayCodes.has(code)) };
    }

    if ((await countActive(userId)) >= cfg.watch.max) {
      throw new DoTError(2001, `监听名单已达上限 ${cfg.watch.max} 只，请先移除后再添加`);
    }

    try {
      const now = new Date();
      const inserted = await db.insert(doTWatchStocks).values({
        userId,
        stockCode: code,
        stockName,
        note,
        targetPrice,
        createdAt: now,
        updatedAt: now,
      }).$returningId();
      const created = await this.findActive(userId, inserted[0]?.id as number);
      return { duplicated: false, item: formatItem(created, todayCodes.has(code)) };
    } catch (error) {
      // 并发添加同一代码可能撞唯一键：按幂等返回已存在记录
      if (isDuplicateKeyError(error)) {
        const [row] = await db
          .select()
          .from(doTWatchStocks)
          .where(and(eq(doTWatchStocks.userId, userId), eq(doTWatchStocks.stockCode, code)))
          .limit(1);
        return { duplicated: true, item: formatItem(row, todayCodes.has(code)) };
      }
      throw error;
    }
  }

  /** 改备注 / 目标买入价（未传的字段保持不变） */
  async update(userId: number, id: number, body: unknown) {
    const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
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
    const todayCodes = await this.todayRecordCodes(userId);
    return { item: formatItem(updated, todayCodes.has(row.stockCode)) };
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

/** 有效名单条数（不含软删） */
async function countActive(userId: number): Promise<number> {
  const db = getDb();
  const rows = await db
    .select({ id: doTWatchStocks.id })
    .from(doTWatchStocks)
    .where(and(eq(doTWatchStocks.userId, userId), isNull(doTWatchStocks.deletedAt)));
  return rows.length;
}

export const doTWatchService = new DoTWatchService();

/** 供 P1 调度器复用：按用户取监听名单代码（仅代码，瘦查询） */
export async function listWatchStockCodes(userId: number): Promise<string[]> {
  const db = getDb();
  const rows = await db
    .select({ stockCode: doTWatchStocks.stockCode })
    .from(doTWatchStocks)
    .where(and(eq(doTWatchStocks.userId, userId), isNull(doTWatchStocks.deletedAt)))
    .orderBy(desc(doTWatchStocks.updatedAt));
  return rows.map((row) => row.stockCode).filter((code) => Boolean(code));
}
