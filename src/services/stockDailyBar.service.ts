import { and, desc, eq, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockDailyBars } from '../db/schema.js';
import { logger } from '../utils/logger.js';
import { getBeijingParts } from '../utils/beijingTime.js';
import { toBeijingDateKey } from '../config/timezone.js';
import { latestTradingDay } from '../utils/tradingDays.js';
import { resolveMarketPhase } from '../modules/data-fetch/marketSession.js';
import { sysConfigService } from './sysConfig.service.js';
import type { KlineRowData } from '../modules/data-fetch/adapters/types.js';

/** 缓存开关配置键（sys_configs.config_key） */
export const KLINE_DB_CACHE_CONFIG_KEY = 'market_kline_db_cache_enabled';

/** 配置内存缓存时长：避免每次取数都打一次配置表 */
const CONFIG_MEMO_MS = 60 * 1000;

/** 批量 upsert 的单批行数（≤500 根时最多 5 批） */
const UPSERT_CHUNK_SIZE = 100;

/** 缓存未命中原因 */
export type KlineCacheMissReason = 'CACHE_DISABLED' | 'INTRADAY_REFRESH' | 'CACHE_INCOMPLETE' | 'CACHE_STALE';

/** 缓存命中判定结果（命中带 rows，未命中带 reason；不用联合类型以兼容 strict:false） */
export interface KlineCacheReadResult {
  hit: boolean;
  rows?: KlineRowData[];
  reason?: KlineCacheMissReason;
}

/** 缓存开关（模块级 memo） */
let configMemo: { enabled: boolean; at: number } | null = null;

/** 开关判定：缺省视为开启；读配置失败不阻断取数 */
async function isCacheEnabled(): Promise<boolean> {
  const now = Date.now();
  if (configMemo && now - configMemo.at < CONFIG_MEMO_MS) return configMemo.enabled;
  try {
    const row = await sysConfigService.getByKey(KLINE_DB_CACHE_CONFIG_KEY);
    const raw = String(row?.configValue ?? 'true').trim().toLowerCase();
    const enabled = raw === 'true' || raw === '1';
    configMemo = { enabled, at: now };
    return enabled;
  } catch (error: any) {
    logger.warn(`读取 ${KLINE_DB_CACHE_CONFIG_KEY} 失败，按开启处理: ${error?.message || error}`);
    return true;
  }
}

/** 统一日期为 YYYY-MM-DD */
function toDateStr(value: unknown): string {
  if (value instanceof Date) return toBeijingDateKey(value);
  return String(value ?? '').slice(0, 10);
}

/**
 * 股票日K本地缓存
 *
 * 为什么独立成服务：
 *   - 工作流只做「先查库、未命中再走外部源」的编排，读写细节不应塞进 handler；
 *   - 命中判定（开关 / 盘中 / 条数 / 最新交易日）需要可注入 now，便于脚本断言。
 */
export class StockDailyBarService {
  /** 取最近 limit 根（按日期升序；不足时返回实际条数） */
  async getRecentBars(code: string, limit: number, adjust = 'qfq'): Promise<KlineRowData[]> {
    const db = getDb();
    const safeLimit = Math.min(500, Math.max(1, Number(limit) || 120));
    const rows = await db
      .select()
      .from(stockDailyBars)
      .where(and(eq(stockDailyBars.stockCode, code), eq(stockDailyBars.adjustType, adjust)))
      .orderBy(desc(stockDailyBars.tradeDate))
      .limit(safeLimit);

    return rows
      .reverse()
      .map((row) => ({
        date: toDateStr(row.tradeDate),
        open: Number(row.open),
        close: Number(row.close),
        high: Number(row.high),
        low: Number(row.low),
        volume: Number(row.volume) || 0,
        amount: Number(row.amount) || 0,
      }));
  }

  /**
   * 批量 upsert（按 stock_code + adjust_type + trade_date 幂等）
   * @returns 实际写入/更新的行数
   */
  async upsertBars(code: string, rows: KlineRowData[], source: string, adjust = 'qfq'): Promise<number> {
    const valid = rows
      .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(toDateStr(row.date)))
      .slice(0, 500);
    if (!valid.length) return 0;

    const db = getDb();
    for (let i = 0; i < valid.length; i += UPSERT_CHUNK_SIZE) {
      const batch = valid.slice(i, i + UPSERT_CHUNK_SIZE).map((row) => ({
        stockCode: code,
        adjustType: adjust,
        tradeDate: toDateStr(row.date),
        open: String(Number(row.open)),
        high: String(Number(row.high)),
        low: String(Number(row.low)),
        close: String(Number(row.close)),
        volume: Math.round(Number(row.volume) || 0),
        amount: row.amount == null ? null : String(Number(row.amount)),
        source,
      }));

      await db
        .insert(stockDailyBars)
        .values(batch)
        // MySQL 逐行取新值：VALUES(col) 指代本批 INSERT 的值，不能用固定常量
        .onDuplicateKeyUpdate({
          set: {
            open: sql`VALUES(open)`,
            high: sql`VALUES(high)`,
            low: sql`VALUES(low)`,
            close: sql`VALUES(close)`,
            volume: sql`VALUES(volume)`,
            amount: sql`VALUES(amount)`,
            source: sql`VALUES(source)`,
            updatedAt: new Date(),
          },
        });
    }
    return valid.length;
  }

  /**
   * 缓存命中判定（规则见方案第四节）
   * 开关 → 盘后/非交易日 → 条数 → 最新交易日；任一不满足即未命中
   */
  async readCache(params: { code: string; limit: number; now?: Date }): Promise<KlineCacheReadResult> {
    const now = params.now ?? new Date();
    const limit = Math.min(500, Math.max(1, Number(params.limit) || 120));

    if (!(await isCacheEnabled())) return { hit: false, reason: 'CACHE_DISABLED' };

    // 盘中（含未开盘）必须走外部源：库里只有昨日收盘，读库会让 K 线变成过时数据
    const phase = resolveMarketPhase(now);
    if (phase !== 'CLOSED' && phase !== 'NON_TRADING_DAY') {
      return { hit: false, reason: 'INTRADAY_REFRESH' };
    }

    const rows = await this.getRecentBars(params.code, limit);
    if (rows.length < limit) return { hit: false, reason: 'CACHE_INCOMPLETE' };

    const expectedLatest = latestTradingDay(getBeijingParts(now.getTime()).dateKey);
    const lastDate = toDateStr(rows[rows.length - 1]?.date);
    if (lastDate < expectedLatest) return { hit: false, reason: 'CACHE_STALE' };

    return { hit: true, rows };
  }

  /** 供取数兜底/运维判断：缓存总开关是否开启 */
  async isCacheEnabled(): Promise<boolean> {
    return isCacheEnabled();
  }

  /** 供测试/运维在改完配置后立即生效（清掉 60s memo） */
  resetConfigMemo(): void {
    configMemo = null;
  }
}

export const stockDailyBarService = new StockDailyBarService();
