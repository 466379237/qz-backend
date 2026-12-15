import { and, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockCheckLatest } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { formatBeijingDateTime, getBeijingParts } from '../utils/beijingTime.js';
import { prevTradingDay } from '../utils/tradingDays.js';
import { logger } from '../utils/logger.js';

/**
 * 股票「当天最新成功检查」登记与判定
 *
 * 口径（与用户确认一致）：
 *   - 只有「成功」且北京时间 >= 15:00 的检查，才把当天日期写入 valid_date；
 *   - 15:00 前成功不写 valid_date（收盘后仍允许再检查一次）；
 *   - 失败不登记（仍可重试）；
 *   - 判定按「用户 + 流程 + 股票」，同一股票可在不同流程各检查一次。
 *
 * 时区：valid_date 用 getBeijingParts 计算（UTC+8，不依赖容器 TZ）；
 *       last_success_at 交给数据库 NOW()（DB 本地 +8），避免 SQL/Node 时区偏差。
 */

/** 收盘时间（分钟）：15:00 整点即算收盘后 */
const CLOSE_MINUTES = 15 * 60;

/** 开盘时间（分钟）：09:30 前视为盘前，沿用前一交易日数据 */
const OPEN_MINUTES = 9 * 60 + 30;

/** 检查流程标识 */
export type StockCheckScene =
  | 'WATCHLIST_PURCHASE'
  | 'CHANNEL_HOLDING'
  | 'REVIEW_STOCK'
  | 'SCHEDULED_AI_WATCH'
  /** 个人复盘「主力行为（洗盘/破位）」判断：同一股票当天 15:00 后只跑一次 */
  | 'TECH_PATTERN';

/** 登记表行（仅暴露业务需要的字段） */
export interface StockCheckLatestRow {
  stockCode: string;
  /** 北京时间 15:00 后成功检查所属日期；null=当天尚未在收盘后成功 */
  validDate: string | null;
  lastSuccessAt: Date | null;
  lastResultJson: string | null;
  lastRunId: number | null;
}

/**
 * 计算本次成功检查可登记的「有效日期」。
 * 15:00 前返回 null（不登记当天），15:00 起返回北京日期 YYYY-MM-DD。
 */
export function resolveValidDate(nowMs: number = Date.now()): string | null {
  const parts = getBeijingParts(nowMs);
  return parts.minutes >= CLOSE_MINUTES ? parts.dateKey : null;
}

/**
 * 当前时刻是否可直接复用该次成功结果（含 09:30 盘前沿用规则）
 *
 * 口径（用户确认）：
 *   - 09:30 前：沿用前一交易日数据，valid_date ≥ 上一交易日即视为最新，不再刷新；
 *   - 09:30–15:00：盘中数据会变化，只认当天登记的结果（正常不会有，因此会重新计算）；
 *   - 15:00 后：当天 15:00 后成功过一次即视为最新。
 *
 * @param validDate 登记表里的「有效日期」（YYYY-MM-DD）
 * @param nowMs 当前时间戳（毫秒），测试可注入
 */
export function isCheckFreshForNow(
  validDate: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!validDate) return false;
  const parts = getBeijingParts(nowMs);
  if (parts.minutes < OPEN_MINUTES) {
    return validDate >= prevTradingDay(parts.dateKey);
  }
  return validDate === parts.dateKey;
}

/** 解析复用快照；非法/空返回 null（调用方应按「未命中」处理，避免新复盘留空） */
export function parseReusableResult(row: StockCheckLatestRow | null | undefined): any | null {
  if (!row?.lastResultJson) return null;
  try {
    const parsed = JSON.parse(row.lastResultJson);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 批量读取指定流程下这些股票的最新登记。
 * 返回 code -> row；无记录的 code 不在 Map 中。
 */
export async function getLatestMap(
  userId: number,
  scene: StockCheckScene,
  codes: Array<string | null | undefined>,
): Promise<Map<string, StockCheckLatestRow>> {
  const uniqCodes = Array.from(new Set(
    codes.map((c) => String(c || '').trim()).filter((c) => c.length > 0),
  ));
  const map = new Map<string, StockCheckLatestRow>();
  if (!userId || uniqCodes.length === 0) return map;

  try {
    const db = getDb();
    const rows = await db
      .select({
        stockCode: stockCheckLatest.stockCode,
        validDate: stockCheckLatest.validDate,
        lastSuccessAt: stockCheckLatest.lastSuccessAt,
        lastResultJson: stockCheckLatest.lastResultJson,
        lastRunId: stockCheckLatest.lastRunId,
      })
      .from(stockCheckLatest)
      .where(and(
        eq(stockCheckLatest.userId, userId),
        eq(stockCheckLatest.scene, scene),
        inArray(stockCheckLatest.stockCode, uniqCodes),
      ));
    for (const row of rows) {
      map.set(String(row.stockCode), {
        stockCode: String(row.stockCode),
        validDate: row.validDate ? String(row.validDate).slice(0, 10) : null,
        lastSuccessAt: row.lastSuccessAt ?? null,
        lastResultJson: row.lastResultJson ?? null,
        lastRunId: row.lastRunId != null ? Number(row.lastRunId) : null,
      });
    }
  } catch (error: any) {
    // 读取失败按「没有历史记录」处理，主流程继续（宁可多跑一次，不能因登记表异常阻断复盘）
    logger.warn(`[stockCheckLatest] 读取最新检查登记失败: scene=${scene}, error=${error?.message || error}`);
  }
  return map;
}

/**
 * 成功检查后登记。仅成功路径调用；失败不要调用。
 * - valid_date = COALESCE(本次有效日期, 原值)：15:00 前成功保留旧值，不覆盖当天有效标记；
 * - 结果快照只保留最近一次，供跨复盘复用。
 */
export async function markSuccess(params: {
  userId: number;
  scene: StockCheckScene;
  stockCode: string;
  /** 成功结果快照（关注股/渠道商为解析后的 parsed，逐股为最终 matched） */
  result?: any;
  runId?: number | null;
  nowMs?: number;
}): Promise<void> {
  const { userId, scene, stockCode, result, runId, nowMs } = params;
  const code = String(stockCode || '').trim();
  if (!userId || !code) return;

  const validDate = resolveValidDate(nowMs);
  // 显式写北京时间：DB 会话时区可能为 UTC（实测 NOW() 比北京慢 8 小时），不能用 NOW()
  const nowText = formatBeijingDateTime(nowMs);
  const resultJson = result != null ? JSON.stringify(result) : null;
  const runIdValue = runId != null && Number(runId) > 0 ? Number(runId) : null;

  try {
    const db = getDb();
    await db.execute(sql`
      INSERT INTO stock_check_latest
        (uuid, user_id, scene, stock_code, valid_date, last_success_at, last_result_json, last_run_id)
      VALUES
        (${generateUuid()}, ${userId}, ${scene}, ${code}, ${validDate}, ${nowText}, ${resultJson}, ${runIdValue})
      ON DUPLICATE KEY UPDATE
        valid_date = COALESCE(${validDate}, valid_date),
        last_success_at = ${nowText},
        last_result_json = COALESCE(${resultJson}, last_result_json),
        last_run_id = COALESCE(${runIdValue}, last_run_id)
    `);
  } catch (error: any) {
    // 登记失败不阻断主流程：最坏结果是下次多跑一次
    logger.warn(`[stockCheckLatest] 登记成功检查失败: scene=${scene}, code=${code}, error=${error?.message || error}`);
    return;
  }
  logger.info(
    `[stockCheckLatest] 已登记: scene=${scene}, code=${code}, validDate=${validDate ?? '-'}, runId=${runIdValue ?? '-'}`,
  );
}
