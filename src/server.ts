import 'dotenv/config';
import './config/timezone.js';
import { serve } from '@hono/node-server';
import app from './app.js';
import { initDatabase } from './config/database.js';
import { logger } from './utils/logger.js';
import { startScheduler } from './jobs/scheduler.js';
import { aiModeService } from './modules/data-analysis/providers/aiMode.provider.js';
import { initToolHandlerRegistry } from './modules/ai-workflow/handlers/tool.handler.js';
import { interruptStaleRuns } from './modules/ai-workflow/runRegistry.js';
import { HOLIDAY_DATA_END_YEAR } from './utils/tradingDays.js';

const PORT = parseInt(process.env.PORT || '6080', 10);

/**
 * 服务启动入口
 * 先初始化数据库连接，再启动HTTP服务
 */
async function main() {
  logger.info(`服务启动中，环境: ${process.env.NODE_ENV || 'development'}`);

  // 节假日数据只覆盖到 2027（且为推算值），2028 起缺失。
  // 每年 10 月官方通知发布后需同步补齐 tradingDays.ts 与 holidays.js，否则节假日会被当作交易日。
  const beijingYear = new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCFullYear();
  if (beijingYear >= HOLIDAY_DATA_END_YEAR) {
    logger.warn(
      `[trading-days] 节假日数据最新到 ${HOLIDAY_DATA_END_YEAR} 年（2027 为推算值），` +
      `当前为 ${beijingYear} 年，请尽快补齐 tradingDays.ts / holidays.js`,
    );
  }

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
      // 数据库就绪后启动统一调度器（任务注册表见 jobs/tasks/index.ts）
      try {
        startScheduler();
      } catch (err: any) {
        logger.warn(`统一调度器启动失败: ${err.message}`);
      }
    }
  );
}

main();

export default app;
