import { logger } from '../utils/logger.js';
import { scheduledPlanTrigger } from '../services/scheduledPlanTrigger.service.js';

/** 扫描间隔：60 秒 */
const INTERVAL_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/**
 * 执行一轮到期扫描（防重入）
 */
async function tick() {
  if (running) return;
  running = true;
  try {
    const summary = await scheduledPlanTrigger.scanAndRun();
    if (summary.ran > 0 || summary.failed > 0) {
      logger.info(
        `定时计划扫描完成: scanned=${summary.scanned}, ran=${summary.ran}, skipped=${summary.skipped}, failed=${summary.failed}`,
      );
    }
  } catch (err: any) {
    logger.error(`定时计划扫描异常: ${err.message}`);
  } finally {
    running = false;
  }
}

/**
 * 启动定时计划调度器（进程内 setInterval，不引入 node-cron）
 */
export function startScheduledPlanRunner() {
  if (timer) return;
  logger.info(`定时计划调度器已启动，间隔 ${INTERVAL_MS / 1000}s`);
  // 启动后稍作延迟再首扫，避免与 DB 初始化抢资源
  setTimeout(() => {
    void tick();
  }, 5_000);
  timer = setInterval(() => {
    void tick();
  }, INTERVAL_MS);
}

/**
 * 停止调度器（测试用）
 */
export function stopScheduledPlanRunner() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
