/**
 * 做T 提醒账本服务（P1）：列表 / 已读 / 静音
 *
 * 边界：
 *   - 所有查询/更新强制带 user_id，越权统一按 1005「不存在」处理（不暴露记录存在性）；
 *   - 列表为瘦投影（不返回 dedupe_key 等内部字段），供宿主 30s 轮询与卡片高亮；
 *   - 提醒由 doTMonitorService 单一入口写入，本服务只负责读与用户态（已读/静音）。
 */
import { and, desc, eq, gte, inArray, isNull } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  intradayTAlerts,
  intradayTRecords,
  doTWatchStocks,
} from '../db/schema.js';
import { DoTError, formatLocalDateTime, num } from '../utils/doTCommon.js';
import { loadDoTConfig } from './doTConfig.service.js';
import { DOT_STATUS } from '../constants/doTParams.js';

export interface ListAlertsParams {
  /** 起始时间（ISO/YYYY-MM-DD HH:mm:ss），默认今天 00:00 */
  since?: string;
  /** 仅未读（read_at IS NULL） */
  unread?: boolean;
  /** 返回条数，默认 50，上限 200 */
  limit?: number;
}

export interface DoTAlertItem {
  id: string;
  stockCode: string;
  stockName: string;
  recordId: number | null;
  watchId: number | null;
  direction: string | null;
  condition: string;
  level: string;
  price: number | null;
  targetPrice: number | null;
  message: string;
  alertCount: number;
  triggeredAt: string | null;
  /** 是否已下发（宿主只对 delivered=false 的未读提醒弹窗） */
  delivered: boolean;
  read: boolean;
  mutedUntil: string | null;
  /** 监听类提醒：该股当前是否仍有未完成做T记录（决定「前往处理」跳做T页还是关注股票页） */
  hasActiveRecord: boolean;
}

class DoTAlertService {
  /** 查询提醒列表（强制按 userId 隔离） */
  async list(userId: number, params: ListAlertsParams = {}): Promise<DoTAlertItem[]> {
    const limit = Math.min(Math.max(Number(params.limit) || 50, 1), 200);
    const since = params.since ? new Date(params.since) : todayStart();
    if (Number.isNaN(since.getTime())) {
      throw new DoTError(1001, 'since 时间格式无效');
    }

    const conditions = [
      eq(intradayTAlerts.userId, userId),
      gte(intradayTAlerts.triggeredAt, since),
    ];
    if (params.unread) conditions.push(isNull(intradayTAlerts.readAt));

    const rows = await getDb()
      .select({
        id: intradayTAlerts.id,
        uuid: intradayTAlerts.uuid,
        recordId: intradayTAlerts.recordId,
        watchId: intradayTAlerts.watchId,
        stockCode: intradayTAlerts.stockCode,
        direction: intradayTAlerts.direction,
        condition: intradayTAlerts.condition,
        level: intradayTAlerts.level,
        price: intradayTAlerts.price,
        targetPrice: intradayTAlerts.targetPrice,
        message: intradayTAlerts.message,
        alertCount: intradayTAlerts.alertCount,
        triggeredAt: intradayTAlerts.triggeredAt,
        deliveredAt: intradayTAlerts.deliveredAt,
        readAt: intradayTAlerts.readAt,
        mutedUntil: intradayTAlerts.mutedUntil,
      })
      .from(intradayTAlerts)
      .where(and(...conditions))
      .orderBy(desc(intradayTAlerts.triggeredAt), desc(intradayTAlerts.id))
      .limit(limit);
    if (rows.length === 0) return [];

    // 补股票名称：记录类取 intraday_t_records，监听类取 do_t_watch_stocks（一次性批量，避免 N+1）
    const recordIds = [...new Set(rows.map((r) => r.recordId).filter((v): v is number => v !== null))];
    const watchIds = [...new Set(rows.map((r) => r.watchId).filter((v): v is number => v !== null))];
    const nameMap = new Map<string, string>();

    if (recordIds.length > 0) {
      const recordRows = await getDb()
        .select({
          id: intradayTRecords.id,
          stockCode: intradayTRecords.stockCode,
          stockName: intradayTRecords.stockName,
        })
        .from(intradayTRecords)
        .where(inArray(intradayTRecords.id, recordIds));
      for (const r of recordRows) nameMap.set(`r${r.id}`, r.stockName);
    }
    if (watchIds.length > 0) {
      const watchRows = await getDb()
        .select({
          id: doTWatchStocks.id,
          stockCode: doTWatchStocks.stockCode,
          stockName: doTWatchStocks.stockName,
        })
        .from(doTWatchStocks)
        .where(inArray(doTWatchStocks.id, watchIds));
      for (const w of watchRows) nameMap.set(`w${w.id}`, w.stockName);
    }

    // 监听类提醒：补充「该股是否仍有未完成做T记录」，前端据此决定跳做T页还是关注股票页
    const watchCodes = [...new Set(rows
      .filter((r) => r.watchId !== null && r.watchId !== undefined)
      .map((r) => r.stockCode))];
    const activeWatchCodes = new Set<string>();
    if (watchCodes.length > 0) {
      const activeRows = await getDb()
        .select({ stockCode: intradayTRecords.stockCode })
        .from(intradayTRecords)
        .where(and(
          eq(intradayTRecords.userId, userId),
          isNull(intradayTRecords.deletedAt),
          inArray(intradayTRecords.stockCode, watchCodes),
          inArray(intradayTRecords.status, [DOT_STATUS.OPEN, DOT_STATUS.PARTIAL]),
        ));
      for (const r of activeRows) activeWatchCodes.add(r.stockCode);
    }

    return rows.map((r) => ({
      id: r.uuid,
      stockCode: r.stockCode,
      stockName: nameMap.get(r.recordId ? `r${r.recordId}` : `w${r.watchId}`) ?? r.stockCode,
      recordId: r.recordId,
      watchId: r.watchId,
      direction: r.direction,
      condition: r.condition,
      level: r.level,
      price: r.price === null || r.price === undefined ? null : num(r.price),
      targetPrice: r.targetPrice === null || r.targetPrice === undefined ? null : num(r.targetPrice),
      message: r.message,
      alertCount: r.alertCount,
      triggeredAt: formatLocalDateTime(r.triggeredAt),
      delivered: r.deliveredAt !== null && r.deliveredAt !== undefined,
      read: r.readAt !== null && r.readAt !== undefined,
      mutedUntil: formatLocalDateTime(r.mutedUntil),
      hasActiveRecord: r.watchId !== null && r.watchId !== undefined && activeWatchCodes.has(r.stockCode),
    }));
  }

  /** 标记单条已读（点击通知/卡片即已读）；返回更新后的提醒 */
  async markRead(userId: number, uuid: string): Promise<DoTAlertItem> {
    const existing = await this.getOwnedOrThrow(userId, uuid);
    if (existing.readAt === null || existing.readAt === undefined) {
      await getDb()
        .update(intradayTAlerts)
        .set({ readAt: new Date() })
        .where(and(eq(intradayTAlerts.userId, userId), eq(intradayTAlerts.uuid, uuid)));
    }
    const [row] = await getDb()
      .select()
      .from(intradayTAlerts)
      .where(and(eq(intradayTAlerts.userId, userId), eq(intradayTAlerts.uuid, uuid)))
      .limit(1);
    return this.formatRow(row);
  }

  /**
   * 静音「该股该条件」一段时间：
   *   更新今日同 user + 同 record/watch + 同 condition 的全部行 muted_until，
   *   runner 从最新行读到静音期，期间新提醒只入库不下发。
   */
  async mute(userId: number, uuid: string, minutesInput?: number): Promise<{ mutedUntil: string }> {
    const existing = await this.getOwnedOrThrow(userId, uuid);
    const config = await loadDoTConfig();
    const minutes = Number(minutesInput);
    const valid = Number.isFinite(minutes) && minutes >= 1 && minutes <= 60 * 24
      ? Math.floor(minutes)
      : config.alert.muteMin;
    const mutedUntil = new Date(Date.now() + valid * 60 * 1000);

    const conditions = [
      eq(intradayTAlerts.userId, userId),
      eq(intradayTAlerts.condition, existing.condition),
      gte(intradayTAlerts.triggeredAt, todayStart()),
    ];
    if (existing.recordId !== null && existing.recordId !== undefined) {
      conditions.push(eq(intradayTAlerts.recordId, existing.recordId));
    } else if (existing.watchId !== null && existing.watchId !== undefined) {
      conditions.push(eq(intradayTAlerts.watchId, existing.watchId));
    } else {
      // 理论上不会出现：记录/监听至少有一个归属
      throw new DoTError(2001, '该提醒无法静音（缺少归属）');
    }

    await getDb()
      .update(intradayTAlerts)
      .set({ mutedUntil })
      .where(and(...conditions));

    return { mutedUntil: formatLocalDateTime(mutedUntil) ?? '' };
  }

  /** 取归属当前用户的提醒行，不存在/越权统一 1005 */
  private async getOwnedOrThrow(userId: number, uuid: string) {
    if (!uuid || !/^[0-9a-f-]{36}$/i.test(uuid)) {
      throw new DoTError(1001, '提醒ID无效');
    }
    const [row] = await getDb()
      .select()
      .from(intradayTAlerts)
      .where(and(eq(intradayTAlerts.userId, userId), eq(intradayTAlerts.uuid, uuid)))
      .limit(1);
    if (!row) throw new DoTError(1005, '提醒不存在');
    return row;
  }

  /** 单行出参（名称在单条操作时从关联表补；取不到回退代码） */
  private async formatRow(row: typeof intradayTAlerts.$inferSelect): Promise<DoTAlertItem> {
    let stockName = row.stockCode;
    let hasActiveRecord = false;
    if (row.recordId) {
      const [r] = await getDb()
        .select({ stockName: intradayTRecords.stockName })
        .from(intradayTRecords)
        .where(eq(intradayTRecords.id, row.recordId))
        .limit(1);
      if (r) stockName = r.stockName;
    } else if (row.watchId) {
      const [w] = await getDb()
        .select({ stockName: doTWatchStocks.stockName })
        .from(doTWatchStocks)
        .where(eq(doTWatchStocks.id, row.watchId))
        .limit(1);
      if (w) stockName = w.stockName;
      // 监听类：该股是否仍有未完成做T记录（决定前端跳转页）
      const [active] = await getDb()
        .select({ id: intradayTRecords.id })
        .from(intradayTRecords)
        .where(and(
          eq(intradayTRecords.userId, row.userId),
          eq(intradayTRecords.stockCode, row.stockCode),
          isNull(intradayTRecords.deletedAt),
          inArray(intradayTRecords.status, [DOT_STATUS.OPEN, DOT_STATUS.PARTIAL]),
        ))
        .limit(1);
      hasActiveRecord = Boolean(active);
    }
    return {
      id: row.uuid,
      stockCode: row.stockCode,
      stockName,
      recordId: row.recordId,
      watchId: row.watchId,
      direction: row.direction,
      condition: row.condition,
      level: row.level,
      price: row.price === null || row.price === undefined ? null : num(row.price),
      targetPrice: row.targetPrice === null || row.targetPrice === undefined ? null : num(row.targetPrice),
      message: row.message,
      alertCount: row.alertCount,
      triggeredAt: formatLocalDateTime(row.triggeredAt),
      delivered: row.deliveredAt !== null && row.deliveredAt !== undefined,
      read: row.readAt !== null && row.readAt !== undefined,
      mutedUntil: formatLocalDateTime(row.mutedUntil),
      hasActiveRecord,
    };
  }
}

function todayStart(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

export const doTAlertService = new DoTAlertService();
