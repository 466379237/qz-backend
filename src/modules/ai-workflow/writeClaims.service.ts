import { and, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { sysConfigs } from '../../db/schema.js';

/**
 * ai_workflow_write_claims 清理（M2 缺口 1 修复）
 *
 * 这张表是写节点的「跨 run 业务批次幂等占位」：batch_key 里带交易日
 * （hotspot_query_v1:{period}:{tradeDate}:{内容哈希}），同一批次无论重跑多少次，
 * 都靠它判定 REPLAYED，避免股池重复写、账本翻倍。
 *
 * 为什么必须清理：它只增不减，没有任何业务查询会扫历史批次，
 * 留着的唯一效果是把表撑大、拖慢唯一键索引。
 *
 * 保留策略（保守但简单）：按 created_at 保留最近 N 天（默认 30，可由
 * sys_configs.ai_workflow_write_claims_retention_days 覆盖）。
 * 为什么不会误删「仍在同一批次重试所需」的行：
 *   1) 批次键内嵌交易日，同一批次的重试/续跑必然发生在该交易日内（最多跨到次日凌晨的自动重试）；
 *   2) 30 天窗口远大于任何一次重试窗口，清理只删 30 天前的行；
 *   3) 即使运营把保留期调到 1 天，最早也只能删掉「昨天之前」的批次，
 *      而当天的批次行一定还在。
 */

export const WRITE_CLAIMS_RETENTION_CONFIG_KEY = 'ai_workflow_write_claims_retention_days';
export const DEFAULT_WRITE_CLAIMS_RETENTION_DAYS = 30;
/** 单批删除条数：避免一次删太多行长时间锁表 */
const BATCH_SIZE = 5000;
/** 单轮最多跑多少批，跑不完下一轮继续 */
const MAX_BATCHES = 20;

const TABLE = 'ai_workflow_write_claims';

export interface PurgeWriteClaimsResult {
  retentionDays: number;
  /** 清理前总行数 */
  before: number;
  /** 本轮删除行数 */
  deleted: number;
  /** 清理后总行数 */
  after: number;
  /** 保留边界（早于该时间的行会被删） */
  cutoff: string;
}

/** 把 db.execute 的两种返回形态（[rows, fields] / rows）统一成数组 */
function normalizeRows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}

async function countRows(): Promise<number> {
  const rows = normalizeRows(await getDb().execute(sql`select count(*) as c from ${sql.raw(TABLE)}`));
  return Number(rows[0]?.c ?? 0);
}

/** 读取保留天数：配置缺失/非法时回落默认值，避免清理任务因为脏配置停摆 */
export async function resolveWriteClaimsRetentionDays(): Promise<number> {
  try {
    const [row] = await getDb()
      .select({ configValue: sysConfigs.configValue })
      .from(sysConfigs)
      .where(and(
        eq(sysConfigs.configKey, WRITE_CLAIMS_RETENTION_CONFIG_KEY),
        eq(sysConfigs.enabled, true),
        isNull(sysConfigs.deletedAt),
      ))
      .limit(1);
    const parsed = Number(row?.configValue);
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  } catch {
    // 配置表不可用时按默认值执行，不阻断清理
  }
  return DEFAULT_WRITE_CLAIMS_RETENTION_DAYS;
}

/**
 * 删除超过保留期的批次占位行。
 * @param options.retentionDays 显式指定保留天数（测试用）；不传则读配置
 */
export async function purgeExpiredWriteClaims(
  options?: { retentionDays?: number },
): Promise<PurgeWriteClaimsResult> {
  const retentionDays = options?.retentionDays ?? await resolveWriteClaimsRetentionDays();
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const cutoff = new Date(cutoffMs);

  const before = await countRows();
  let deleted = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const rows = normalizeRows(await getDb().execute(sql`
      delete from ${sql.raw(TABLE)}
      where created_at < ${cutoff}
      limit ${BATCH_SIZE}
    `));
    const affected = Number(rows[0]?.affectedRows ?? rows[0]?.affected_rows ?? 0);
    deleted += affected;
    if (affected < BATCH_SIZE) break;
  }
  const after = await countRows();
  return { retentionDays, before, deleted, after, cutoff: cutoff.toISOString() };
}
