import { logger } from '../utils/logger.js';
import { gridTradingMonitorService } from '../services/gridTradingMonitor.service.js';
import { isTradingDay } from '../utils/tradingDays.js';

/**
 * 基础心跳：60 秒
 * 做T监听行情已迁到 doTMonitorRunner（与做T记录巡检同一调度器），
 * 本调度器只保留网格监控自身语义，因此回到 60s 心跳。
 */
const INTERVAL_MS = 60_000;
/** 网格监控自身节流间隔：60 秒（需求：每隔 1 分钟自动执行一次价格比较） */
const GRID_INTERVAL_MS = 60_000;

/** A 股盘中时段：上午 09:30–11:30，下午 13:00–15:00 */
const TRADING_SESSIONS = [
  { start: 9 * 60 + 30, end: 11 * 60 + 30 },
  { start: 13 * 60, end: 15 * 60 },
];

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
/** 网格监控上次执行时刻（ms），用于 60s 节流 */
let lastGridRunAt = 0;

/** 上一次因非交易日/非盘中跳过的日期，避免每分钟重复打日志 */
let lastSkipKey: string | null = null;

/** 格式化为 YYYY-MM-DD（本地时区） */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 是否处于 A 股盘中时段（周一至周五 09:30–11:30 / 13:00–15:00，本地时间） */
function isTradingTime(date: Date): boolean {
  const minutes = date.getHours() * 60 + date.getMinutes();
  return TRADING_SESSIONS.some((s) => minutes >= s.start && minutes < s.end);
}

/**
 * 执行一轮监控（防重入）
 * 门禁：仅「交易日 + 盘中时段」执行；非交易日（周末+法定节假日）或非盘中（集合竞价/午休/收盘后）
 * 直接跳过，不取价、不判定触发，避免非交易时段误报
 *
 * 每个 tick 做一件事：
 *   网格监控：按 60s 节流执行（保持原语义）；做T监听已迁至 doTMonitorRunner。
 */
async function tick() {
  if (running) return;

  const now = new Date();
  const todayStr = formatDate(now);
  if (!isTradingDay(todayStr) || !isTradingTime(now)) {
    const skipKey = `${todayStr}_${isTradingDay(todayStr) ? 'non_session' : 'non_trading_day'}`;
    if (lastSkipKey !== skipKey) {
      logger.info(`网格监控：${skipKey} 非盘中执行时段，跳过执行`);
      lastSkipKey = skipKey;
    }
    return;
  }
  lastSkipKey = null;

  running = true;
  try {
    const nowMs = now.getTime();
    if (nowMs - lastGridRunAt >= GRID_INTERVAL_MS) {
      lastGridRunAt = nowMs;
      await gridTradingMonitorService.run();
    }
  } catch (err: any) {
    logger.error(`网格监控异常: ${err.message}`);
  } finally {
    running = false;
  }
}

/**
 * 启动网格交易监控调度器（进程内 setInterval，与定时计划调度器同模式）
 */
export function startGridTradingMonitorRunner() {
  if (timer) return;
  logger.info(`网格监控调度器已启动，心跳 ${INTERVAL_MS / 1000}s（网格 60s 节流）`);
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