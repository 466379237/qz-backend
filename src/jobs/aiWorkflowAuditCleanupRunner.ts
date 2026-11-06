import { logger } from '../utils/logger.js';
import {
  purgeExpiredAuditLogs,
  resolveAuditRetentionDays,
} from '../services/aiWorkflowAudit.service.js';

/**
 * AI 工作流操作审计（ai_workflow_audit_logs）清理任务
 *
 * 这张表只增不改：每次创建/草稿/发布/回滚/提示词变更各写 1 行。
 * 不清理就会无限膨胀，最终拖慢按时间范围的审计查询。
 *
 * 形态与 ai_workflow_write_claims 清理一致：
 *   - 6 小时检查一次，启动后延迟 120 秒，避开启动高峰；
 *   - 保留期读 sys_configs.ai_workflow_audit_retention_days，非法/缺失回落 365 天；
 *   - 分批删除（5000/批、单轮最多 20 批），避免长事务锁表；
 *   - 每轮日志给出删除条数与耗时，跑不完下一轮继续。
 *
 * 失败隔离：表未建、配置不可读等异常只告警，不影响主服务。
 */

/** 6 小时检查一次，与埋点/批次占位清理同节奏 */
const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/**
 * 执行一轮清理（导出便于运维手动触发与验收脚本调用）。
 * 返回是否真正执行（上一轮未结束时返回 false）。
 */
export async function runAuditCleanupOnce(): Promise<boolean> {
  if (running) return false;
  running = true;
  try {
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
  } catch (error: any) {
    // 表还没建等异常不影响主服务
    logger.warn(`[AI-WORKFLOW] 审计清理失败: ${error?.message ?? error}`);
  } finally {
    running = false;
  }
  return true;
}

/** 启动清理调度器（进程内 setInterval，与现有 runner 同模式） */
export async function startAiWorkflowAuditCleanupRunner() {
  if (timer) return;
  const retentionDays = await resolveAuditRetentionDays();
  logger.info(`AI 工作流审计清理调度器已启动（保留 ${retentionDays} 天，间隔 ${RUN_INTERVAL_MS / 3600000}h）`);
  // 启动后延迟 120 秒再跑，避开启动高峰
  setTimeout(() => {
    void runAuditCleanupOnce();
  }, 120_000);
  timer = setInterval(() => {
    void runAuditCleanupOnce();
  }, RUN_INTERVAL_MS);
}

export function stopAiWorkflowAuditCleanupRunner() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
