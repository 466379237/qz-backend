import { logger } from '../../utils/logger.js';
import { purgeExpiredWriteClaims } from '../../modules/ai-workflow/writeClaims.service.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * AI 工作流写节点批次占位（ai_workflow_write_claims）清理任务
 *
 * 保留期按交易日/天数配置（默认 30 天），策略与「为什么不会误删仍在重试的批次」
 * 见 writeClaims.service.ts。这里只负责「扫什么」，
 * 失败由调度器统一记录为 FAILED，不影响其它任务。
 */

const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

async function cleanupOnce(): Promise<void> {
  const result = await purgeExpiredWriteClaims();
  if (result.deleted > 0) {
    logger.info(
      `[AI-WORKFLOW] 批次占位清理完成：删除 ${result.deleted} 行（保留 ${result.retentionDays} 天，`
      + `${result.before} → ${result.after}，cutoff=${result.cutoff}）`,
    );
  }
}

export const aiWorkflowWriteClaimsCleanupTask: SchedulerTask = {
  key: 'ai-write-claims-cleanup',
  name: 'AI 写节点占位清理',
  intervalMs: RUN_INTERVAL_MS,
  gate: 'always',
  initialDelayMs: 90_000,
  lockTtlMs: 30 * 60 * 1000,
  run: cleanupOnce,
};
