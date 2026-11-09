import { logger } from '../../utils/logger.js';
import { purgeExpiredAuditLogs } from '../../services/aiWorkflowAudit.service.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * AI 工作流操作审计（ai_workflow_audit_logs）清理任务
 *
 * 这张表只增不改：每次创建/草稿/发布/回滚/提示词变更各写 1 行。
 * 不清理就会无限膨胀，最终拖慢按时间范围的审计查询。
 * 保留期读 sys_configs.ai_workflow_audit_retention_days（默认 365 天），
 * 分批删除（5000/批、单轮最多 20 批），避免长事务锁表。
 */

const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * 执行一轮清理（导出便于运维手动触发与验收脚本调用）。
 * 错误交由调用方处理：调度器会记为 FAILED 并隔离，不影响其它任务。
 */
export async function runAuditCleanupOnce(): Promise<boolean> {
  const result = await purgeExpiredAuditLogs();
  if (result.deleted > 0) {
    logger.info(
      `[AI-WORKFLOW] 审计清理完成：删除 ${result.deleted} 行`
      + `（保留 ${result.retentionDays} 天，${result.before} → ${result.after}，`
      + `耗时 ${result.durationMs}ms，分批 [${result.batches.map((b) => `${b.size}/${b.durationMs}ms`).join(', ')}]，`
      + `cutoff=${result.cutoff}）`,
    );
  } else {
    logger.info(
      `[AI-WORKFLOW] 审计清理完成：无过期数据`
      + `（保留 ${result.retentionDays} 天，当前 ${result.after} 行，耗时 ${result.durationMs}ms）`,
    );
  }
  return true;
}

export const aiWorkflowAuditCleanupTask: SchedulerTask = {
  key: 'ai-audit-cleanup',
  name: 'AI 审计日志清理',
  intervalMs: RUN_INTERVAL_MS,
  gate: 'always',
  initialDelayMs: 120_000,
  lockTtlMs: 30 * 60 * 1000,
  async run() {
    await runAuditCleanupOnce();
  },
};
