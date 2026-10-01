import { logger } from '../utils/logger.js';
import { gridTradingMonitorService } from '../services/gridTradingMonitor.service.js';

/** 监控间隔：60 秒（需求：每隔 1 分钟自动执行一次价格比较） */
const INTERVAL_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/**
 * 执行一轮网格监控（防重入）
 */
async function tick() {
  if (running) return;
  running = true;
  try {
    await gridTradingMonitorService.run();
  } catch (err: any) {
    logger.error(`网格交易监控异常: ${err.message}`);
  } finally {
    running = false;
  }
}

/**
 * 启动网格交易监控调度器（进程内 setInterval，与定时计划调度器同模式）
 */
export function startGridTradingMonitorRunner() {
  if (timer) return;
  logger.info(`网格交易监控调度器已启动，间隔 ${INTERVAL_MS / 1000}s`);
  // 启动后稍作延迟再首轮执行，避免与 DB 初始化/其它调度器抢资源
  setTimeout(() => {
    void tick();
  }, 8_000);
  timer = setInterval(() => {
    void tick();
  }, INTERVAL_MS);
}

/**
 * 停止调度器（测试用）
 */
export function stopGridTradingMonitorRunner() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}