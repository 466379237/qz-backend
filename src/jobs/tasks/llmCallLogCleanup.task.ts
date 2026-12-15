import { logger } from '../../utils/logger.js';
import { purgeExpiredLlmCallLogs, LLM_CALL_LOG_RETENTION_DAYS } from '../../services/llmCallLog.service.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * 大模型调用日志（llm_call_logs）清理任务
 *
 * 需求：所有大模型调用日志保留 7 天，超过 7 天自动销毁。
 * 这张表按「每一次真实模型调用」写一行，属于持续增长的旁路日志，
 * 不清会无限膨胀；这里每 6 小时分批删除超期行（5000/批、单轮最多 20 批），
 * 避免一次性 DELETE 长时间锁表。
 */

const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** 执行一轮清理（导出便于运维手动触发与验收脚本调用） */
export async function runLlmCallLogCleanupOnce(): Promise<boolean> {
  const result = await purgeExpiredLlmCallLogs({ retentionDays: LLM_CALL_LOG_RETENTION_DAYS });
  if (result.deleted > 0) {
    logger.info(
      `[llm-call-log] 清理完成：删除 ${result.deleted} 行`
      + `（保留 ${result.retentionDays} 天，${result.before} → ${result.after}，`
      + `耗时 ${result.durationMs}ms，cutoff=${result.cutoff}）`,
    );
  } else {
    logger.info(
      `[llm-call-log] 清理完成：无过期数据`
      + `（保留 ${result.retentionDays} 天，当前 ${result.after} 行，耗时 ${result.durationMs}ms）`,
    );
  }
  return true;
}

export const llmCallLogCleanupTask: SchedulerTask = {
  key: 'llm-call-log-cleanup',
  name: '大模型调用日志清理',
  intervalMs: RUN_INTERVAL_MS,
  gate: 'always',
  initialDelayMs: 180_000,
  lockTtlMs: 30 * 60 * 1000,
  async run() {
    await runLlmCallLogCleanupOnce();
  },
};
