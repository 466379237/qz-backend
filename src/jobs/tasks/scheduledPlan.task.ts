import { logger } from '../../utils/logger.js';
import { scheduledPlanTrigger } from '../../services/scheduledPlanTrigger.service.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * 定时计划扫描任务
 *
 * 原 scheduledPlanRunner：60s 一次、无时间门禁。
 * 收口到统一调度器后只保留「扫什么」，防重入/租约/执行记录由调度器负责。
 */
export const scheduledPlanTask: SchedulerTask = {
  key: 'scheduled-plan',
  name: '定时计划扫描',
  intervalMs: 60_000,
  gate: 'always',
  initialDelayMs: 5_000,
  lockTtlMs: 2 * 60 * 1000,
  async run() {
    const summary = await scheduledPlanTrigger.scanAndRun();
    if (summary.ran > 0 || summary.failed > 0) {
      logger.info(
        `定时计划扫描完成: scanned=${summary.scanned}, ran=${summary.ran}, `
        + `skipped=${summary.skipped}, failed=${summary.failed}`,
      );
    }
  },
};
