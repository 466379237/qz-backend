import { sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { sysAlertLogs } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';

/** 告警类型：工作流触发日级 LLM 配额上限 */
export const WORKFLOW_QUOTA_EXCEEDED = 'WORKFLOW_QUOTA_EXCEEDED';

/** 去重窗口：同工作流同错误码 10 分钟内只落一条，避免行情高频轮询刷爆告警表 */
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;

/**
 * 系统告警服务
 *
 * 边界：
 *   - 只负责「记录告警」，不负责外部通知通道；
 *   - 写库失败只告警，绝不影响业务主流程（行情取数）；
 *   - 结构化日志固定 [ALERT] 前缀，便于日志系统采集。
 */
export const systemAlertService = {
  /** 行情工作流触发日级配额上限时调用 */
  async raiseQuotaExceeded(input: {
    workflowKey: string;
    runId?: number | null;
    detail?: string;
  }): Promise<void> {
    const now = new Date();
    const bucket = Math.floor(now.getTime() / DEDUPE_WINDOW_MS);
    const dedupeKey = `${WORKFLOW_QUOTA_EXCEEDED}:${input.workflowKey}:${bucket}`;
    const message = `行情工作流 ${input.workflowKey} 触发日级配额上限（QUOTA_DAILY_EXCEEDED）`;
    logger.error(
      `[ALERT][${WORKFLOW_QUOTA_EXCEEDED}] ${message}`
      + `${input.runId ? ` runId=${input.runId}` : ''}`
      + `${input.detail ? ` detail=${input.detail}` : ''}`,
    );
    try {
      await getDb()
        .insert(sysAlertLogs)
        .values({
          uuid: generateUuid(),
          alertType: WORKFLOW_QUOTA_EXCEEDED,
          level: 'WARNING',
          source: 'market-data',
          workflowKey: input.workflowKey,
          runId: input.runId ?? null,
          errorCode: 'QUOTA_DAILY_EXCEEDED',
          message,
          dedupeKey,
          occurredAt: now,
          createdAt: now,
        })
        .onDuplicateKeyUpdate({ set: { message: sql`VALUES(message)` } });
    } catch (error: any) {
      logger.warn(`[ALERT] 告警落库失败: ${error?.message || error}`);
    }
  },
};
