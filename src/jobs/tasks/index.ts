import type { SchedulerTask } from '../scheduler.js';
import { scheduledPlanTask } from './scheduledPlan.task.js';
import { gridTradingMonitorTask } from './gridTradingMonitor.task.js';
import { doTMonitorTask } from './doTMonitor.task.js';
import { analyticsCleanupTask } from './analyticsCleanup.task.js';
import { aiWorkflowWriteClaimsCleanupTask } from './aiWorkflowWriteClaimsCleanup.task.js';
import { aiWorkflowAuditCleanupTask } from './aiWorkflowAuditCleanup.task.js';
import { marketDataRunCleanupTask } from './marketDataRunCleanup.task.js';
import { watchlistParamRefreshTask } from './watchlistParamRefresh.task.js';
import { llmCallLogCleanupTask } from './llmCallLogCleanup.task.js';

/**
 * 调度任务注册表
 *
 * 新增后台任务只需要在这里加一行，server.ts 不用改；
 * 执行顺序由各任务的 nextRunAt 决定，互相独立、互不阻塞。
 */
export const SCHEDULER_TASKS: SchedulerTask[] = [
  scheduledPlanTask,
  gridTradingMonitorTask,
  doTMonitorTask,
  analyticsCleanupTask,
  aiWorkflowWriteClaimsCleanupTask,
  aiWorkflowAuditCleanupTask,
  marketDataRunCleanupTask,
  watchlistParamRefreshTask,
  llmCallLogCleanupTask,
];
