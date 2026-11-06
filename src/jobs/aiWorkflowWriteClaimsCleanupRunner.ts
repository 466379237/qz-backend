import { logger } from '../utils/logger.js';
import {
  purgeExpiredWriteClaims,
  resolveWriteClaimsRetentionDays,
} from '../modules/ai-workflow/writeClaims.service.js';

/**
 * AI 工作流写节点批次占位（ai_workflow_write_claims）清理任务
 *
 * 保留期按交易日/天数配置（默认 30 天），策略与「为什么不会误删仍在重试的批次」
 * 见 writeClaims.service.ts。这里只负责定时触发 + 分批删除的失败隔离：
 * 清理失败不影响主服务，下一轮继续。
 */

/** 6 小时检查一次，与埋点清理同节奏 */
const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

async function cleanupOnce() {
  if (running) return;
  running = true;
  try {
    const result = await purgeExpiredWriteClaims();
    if (result.deleted > 0) {
      logger.info(
        `[AI-WORKFLOW] 批次占位清理完成：删除 ${result.deleted} 行（保留 ${result.retentionDays} 天，`
        + `${result.before} → ${result.after}，cutoff=${result.cutoff}）`,
      );
    }
  } catch (error: any) {
    // 表还没建等异常不影响主服务
    logger.warn(`[AI-WORKFLOW] 批次占位清理失败: ${error?.message ?? error}`);
  } finally {
    running = false;
  }
}

/** 启动清理调度器（进程内 setInterval，与现有 runner 同模式） */
export async function startAiWorkflowWriteClaimsCleanupRunner() {
  if (timer) return;
  const retentionDays = await resolveWriteClaimsRetentionDays();
  logger.info(`AI 工作流批次占位清理调度器已启动（保留 ${retentionDays} 天，间隔 ${RUN_INTERVAL_MS / 3600000}h）`);
  // 启动后延迟 90 秒再跑，避开启动高峰
  setTimeout(() => {
    void cleanupOnce();
  }, 90_000);
  timer = setInterval(() => {
    void cleanupOnce();
  }, RUN_INTERVAL_MS);
}

export function stopAiWorkflowWriteClaimsCleanupRunner() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
