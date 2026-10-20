import { getDb } from '../config/database.js';
import { logger } from '../utils/logger.js';

/**
 * 埋点数据清理任务
 *
 * 只保留最近 90 天的行为数据：再久远的记录对「使用习惯」分析没有价值，
 * 留着的唯一效果是把表撑大。
 *
 * 为什么用分批 DELETE：
 *   一次性删几十万行会长时间锁表、撑爆 redo log。
 *   每批 5000 条、最多 20 批，跑不完下一轮继续，最终一致。
 *
 * 时区说明：client_ts 存的是 UTC，NOW() 在容器里也是 UTC，
 * 两者直接比较即可，不需要 +8 小时（报表聚合才需要）。
 */

/** 6 小时检查一次，比每天定点更简单可靠 */
const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 保留天数 */
const RETENTION_DAYS = 90;
/** 单批删除条数 */
const BATCH_SIZE = 5000;
/** 单轮最多跑多少批 */
const MAX_BATCHES = 20;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

async function cleanupOnce() {
  if (running) return;
  running = true;
  try {
    const pool = getDb().$client;
    let removed = 0;

    for (let i = 0; i < MAX_BATCHES; i++) {
      // 表名与 LIMIT 都是代码里的常量，不存在注入风险
      const [result]: any = await pool.query(
        `DELETE FROM analytics_events
         WHERE client_ts < DATE_SUB(NOW(), INTERVAL ${RETENTION_DAYS} DAY)
         LIMIT ${BATCH_SIZE}`
      );
      const affected = Number(result?.affectedRows ?? 0);
      removed += affected;
      if (affected < BATCH_SIZE) break;
    }

    if (removed > 0) {
      logger.info(`[ANALYTICS] 清理完成：删除 ${removed} 条超过 ${RETENTION_DAYS} 天的埋点数据`);
    }
  } catch (error: any) {
    // 表还没建等异常不影响主服务
    logger.warn(`[ANALYTICS] 清理任务失败: ${error?.message ?? error}`);
  } finally {
    running = false;
  }
}

/** 启动清理调度器（进程内 setInterval，与现有 runner 同模式） */
export function startAnalyticsCleanupRunner() {
  if (timer) return;
  logger.info(`埋点清理调度器已启动（保留 ${RETENTION_DAYS} 天，间隔 ${RUN_INTERVAL_MS / 3600000}h）`);
  // 启动后延迟 60 秒再跑，避开启动高峰
  setTimeout(() => {
    void cleanupOnce();
  }, 60_000);
  timer = setInterval(() => {
    void cleanupOnce();
  }, RUN_INTERVAL_MS);
}

export function stopAnalyticsCleanupRunner() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
