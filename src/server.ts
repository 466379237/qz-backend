import 'dotenv/config';
import { serve } from '@hono/node-server';
import app from './app.js';
import { initDatabase } from './config/database.js';
import { logger } from './utils/logger.js';
import { startScheduledPlanRunner } from './jobs/scheduledPlanRunner.js';
import { startGridTradingMonitorRunner } from './jobs/gridTradingMonitorRunner.js';
import { startDoTMonitorRunner } from './jobs/doTMonitorRunner.js';
import { startAnalyticsCleanupRunner } from './jobs/analyticsCleanupRunner.js';
import { startAiWorkflowWriteClaimsCleanupRunner } from './jobs/aiWorkflowWriteClaimsCleanupRunner.js';
import { startAiWorkflowAuditCleanupRunner } from './jobs/aiWorkflowAuditCleanupRunner.js';
import { aiModeService } from './modules/data-analysis/providers/aiMode.provider.js';
import { initToolHandlerRegistry } from './modules/ai-workflow/handlers/tool.handler.js';
import { interruptStaleRuns } from './modules/ai-workflow/runRegistry.js';

const PORT = parseInt(process.env.PORT || '3000', 10);

/**
 * 服务启动入口
 * 先初始化数据库连接，再启动HTTP服务
 */
async function main() {
  logger.info(`服务启动中，环境: ${process.env.NODE_ENV || 'development'}`);

  // 初始化数据库连接
  try {
    await initDatabase();
    logger.info('数据库连接成功');
    // 重启兜底：把上次遗留的 running 调试记录置为 interrupted
    try {
      await aiModeService.markInterruptedRuns();
    } catch (err: any) {
      logger.warn(`清理 running 调试记录失败: ${err.message}`);
    }
    // 写工具硬门禁：库中一旦出现 WRITE/read_only<>1 行，拒绝注册全部只读工具并告警
    try {
      const gate = await initToolHandlerRegistry();
      if (!gate.ok) {
        logger.error(`[ai-tool-gate] 启动自检未通过，只读工具已全部拒绝注册（${gate.offending.length} 条异常行）`);
      }
    } catch (err: any) {
      logger.error(`[ai-tool-gate] 启动自检异常，只读工具已全部拒绝注册: ${err.message}`);
    }
    // 重启兜底：上次进程遗留的 RUNNING / PENDING 工作流执行置 INTERRUPTED，供续跑接管
    try {
      await interruptStaleRuns();
    } catch (err: any) {
      logger.warn(`工作流执行记录重启兜底失败: ${err.message}`);
    }
  } catch (error: any) {
    logger.warn(`数据库连接失败: ${error.message}`);
    logger.warn('服务将继续启动，但数据库相关接口将不可用');
  }

  serve(
    { fetch: app.fetch, port: PORT },
    (info) => {
      logger.info(`服务已启动: http://localhost:${info.port}`);
      logger.info(`健康检查: http://localhost:${info.port}/api/health`);
      // 数据库就绪后注册定时计划扫描 + 网格交易监控
      try {
        startScheduledPlanRunner();
      } catch (err: any) {
        logger.warn(`定时计划调度器启动失败: ${err.message}`);
      }
      try {
        startGridTradingMonitorRunner();
      } catch (err: any) {
        logger.warn(`网格交易监控调度器启动失败: ${err.message}`);
      }
      try {
        startDoTMonitorRunner();
      } catch (err: any) {
        logger.warn(`做T监控调度器启动失败: ${err.message}`);
      }
      try {
        startAnalyticsCleanupRunner();
      } catch (err: any) {
        logger.warn(`埋点清理调度器启动失败: ${err.message}`);
      }
      // 批次占位清理：启动时读保留期配置是异步的，失败只告警不阻断启动
      void startAiWorkflowWriteClaimsCleanupRunner().catch((err: any) => {
        logger.warn(`AI 工作流批次占位清理调度器启动失败: ${err.message}`);
      });
      // 审计清理：同上，只增表的 TTL，失败不影响主服务
      void startAiWorkflowAuditCleanupRunner().catch((err: any) => {
        logger.warn(`AI 工作流审计清理调度器启动失败: ${err.message}`);
      });
    }
  );
}

main();

export default app;
