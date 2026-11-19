import { and, inArray, lt } from 'drizzle-orm';
import { logger } from '../../utils/logger.js';
import { getDb } from '../../config/database.js';
import { aiWorkflowRuns, aiWorkflowStepRuns, aiWorkflowRunVars, aiWorkflows } from '../../db/schema.js';
import { sysConfigService } from '../../services/sysConfig.service.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * 行情数据获取工作流执行记录清理任务
 *
 * 为什么需要：行情是高频率路径（做T监控 15s / 网格每分钟），一旦开关打开，
 * run / step / var 三张表会持续增长。这里只清理 market_* 三条工作流，
 * 业务工作流的执行记录不受影响。
 *
 * 保留期读 sys_configs.market_data_run_retention_days（默认 3 天）；
 * 分批删除（500 run/批、单轮最多 20 批），避免长事务锁表。
 */

const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 500;
const MAX_BATCHES = 20;

const MARKET_DATA_WORKFLOW_KEYS = [
  'market_quote_v1',
  'market_kline_v1',
  'market_sector_v1',
  'market_overseas_index_v1',
];

async function readRetentionDays(): Promise<number> {
  try {
    const row: any = await sysConfigService.getByKey('market_data_run_retention_days');
    if (!row || row.deletedAt) return 3;
    const days = Number(row.configValue);
    return Number.isFinite(days) && days > 0 ? Math.floor(days) : 3;
  } catch {
    return 3;
  }
}

/** 执行一轮清理（导出便于运维手动触发） */
export async function runMarketDataCleanupOnce(): Promise<{ deleted: number; retentionDays: number }> {
  const db = getDb();
  const retentionDays = await readRetentionDays();
  const cutoff = new Date(Date.now() - retentionDays * 24 * 3600 * 1000);

  const workflows = await db
    .select({ id: aiWorkflows.id })
    .from(aiWorkflows)
    .where(inArray(aiWorkflows.workflowKey, MARKET_DATA_WORKFLOW_KEYS));
  const workflowIds = workflows.map((item) => Number(item.id));
  if (!workflowIds.length) return { deleted: 0, retentionDays };

  let deleted = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const rows = await db
      .select({ id: aiWorkflowRuns.id })
      .from(aiWorkflowRuns)
      .where(and(inArray(aiWorkflowRuns.workflowId, workflowIds), lt(aiWorkflowRuns.createdAt, cutoff)))
      .limit(BATCH_SIZE);
    const runIds = rows.map((row) => Number(row.id));
    if (!runIds.length) break;

    // 先删子表再删主表，避免留下孤儿行
    await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, runIds));
    await db.delete(aiWorkflowRunVars).where(inArray(aiWorkflowRunVars.runId, runIds));
    await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, runIds));
    deleted += runIds.length;
    if (runIds.length < BATCH_SIZE) break;
  }

  if (deleted > 0) {
    logger.info(`[market-data] 执行记录清理完成：删除 ${deleted} 条 run（保留 ${retentionDays} 天，cutoff=${cutoff.toISOString()}）`);
  }
  return { deleted, retentionDays };
}

export const marketDataRunCleanupTask: SchedulerTask = {
  key: 'market-data-run-cleanup',
  name: '行情工作流执行记录清理',
  intervalMs: RUN_INTERVAL_MS,
  gate: 'always',
  initialDelayMs: 180_000,
  lockTtlMs: 30 * 60 * 1000,
  async run() {
    await runMarketDataCleanupOnce();
  },
};
