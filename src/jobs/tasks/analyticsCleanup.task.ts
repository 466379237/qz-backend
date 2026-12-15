import { getDb } from '../../config/database.js';
import { logger } from '../../utils/logger.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * 埋点数据清理任务
 *
 * 只保留最近 90 天的行为数据：再久远的记录对「使用习惯」分析没有价值。
 * 分批 DELETE（5000/批、单轮最多 20 批），避免一次性删几十万行造成长事务锁表。
 * 时区说明：client_ts 已统一为北京墙钟，NOW() 使用 +08 会话，两者可直接比较。
 */

const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RETENTION_DAYS = 90;
const BATCH_SIZE = 5000;
const MAX_BATCHES = 20;

async function cleanupOnce(): Promise<void> {
  const pool = getDb().$client;
  let removed = 0;

  for (let i = 0; i < MAX_BATCHES; i++) {
    // 表名与 LIMIT 都是代码里的常量，不存在注入风险
    const [result]: any = await pool.query(
      `DELETE FROM analytics_events
       WHERE client_ts < DATE_SUB(NOW(), INTERVAL ${RETENTION_DAYS} DAY)
       LIMIT ${BATCH_SIZE}`,
    );
    const affected = Number(result?.affectedRows ?? 0);
    removed += affected;
    if (affected < BATCH_SIZE) break;
  }

  if (removed > 0) {
    logger.info(`[ANALYTICS] 清理完成：删除 ${removed} 条超过 ${RETENTION_DAYS} 天的埋点数据`);
  }
}

export const analyticsCleanupTask: SchedulerTask = {
  key: 'analytics-cleanup',
  name: '埋点清理',
  intervalMs: RUN_INTERVAL_MS,
  gate: 'always',
  initialDelayMs: 60_000,
  lockTtlMs: 30 * 60 * 1000,
  run: cleanupOnce,
};
