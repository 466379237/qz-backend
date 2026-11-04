/**
 * 做T 监控调度器（P1）
 *
 * 为什么用「10s 基础 tick + tick 内动态节流」而不是两个 setInterval：
 *   常规间隔 15s、开盘前 15 分钟降噪 30s、14:45 后尾盘提速 10s，
 *   单定时器按当前时刻决定节流阈值，重建/销毁 interval 反而容易在边界丢轮次。
 *
 * 门禁与网格监控一致：仅交易日 + 盘中时段（09:30–11:30 / 13:00–15:00）执行；
 * 非交易时段不取价、不判定，尾盘提醒（14:45 后）天然落在下午盘时段内。
 *
 * 配置（intervalSec/lateTime）每分钟最多回源一次，避免每 tick 打 sys_configs。
 */
import { logger } from '../utils/logger.js';
import { isTradingDay } from '../utils/tradingDays.js';
import { doTMonitorService } from '../services/doTMonitor.service.js';
import { doTWatchQuoteService } from '../services/doTWatchQuote.service.js';
import { loadDoTConfig } from '../services/doTConfig.service.js';
import { DOT_ALERT_DEFAULTS } from '../constants/doTParams.js';

/** 基础心跳：10s（也是尾盘提速后的最小间隔） */
const TICK_MS = 10_000;

/** 间隔配置最多每 60s 回源一次 */
const CONFIG_REFRESH_MS = 60_000;

/** 开盘后前 15 分钟（09:30–09:45）降噪间隔 */
const OPEN_QUIET_END = 9 * 60 + 45;

const TRADING_SESSIONS = [
  { start: 9 * 60 + 30, end: 11 * 60 + 30 },
  { start: 13 * 60, end: 15 * 60 },
];

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** 上一轮实际执行时刻（节流依据） */
let lastRunAt = 0;
/** 上一次因非交易日/非盘中跳过的日期键，避免重复打日志 */
let lastSkipKey: string | null = null;
/** 缓存的间隔配置（显式类型：常量对象被推断为字面量类型，赋值需放宽） */
let cachedIntervalSec: number = DOT_ALERT_DEFAULTS.intervalSec;
let cachedLateTime: string = DOT_ALERT_DEFAULTS.lateTime;
let lastConfigRefreshAt = 0;

/** 格式化为 YYYY-MM-DD（本地时区） */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 是否处于 A 股盘中时段（本地时间） */
function isTradingTime(date: Date): boolean {
  const minutes = date.getHours() * 60 + date.getMinutes();
  return TRADING_SESSIONS.some((s) => minutes >= s.start && minutes < s.end);
}

/** HH:mm 转当日分钟数，非法返回 null */
function hhmmToMinutes(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

/**
 * 按当前时刻计算有效轮询间隔：
 *   尾盘（lateTime 后）10s；开盘前 15 分钟 30s 降噪；其余取配置 intervalSec（默认 15s）
 */
function resolveEffectiveIntervalMs(now: Date): number {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const lateMinutes = hhmmToMinutes(cachedLateTime);
  if (lateMinutes !== null && minutes >= lateMinutes) {
    return DOT_ALERT_DEFAULTS.closeIntervalSec * 1000;
  }
  if (minutes >= 9 * 60 + 30 && minutes < OPEN_QUIET_END) {
    return DOT_ALERT_DEFAULTS.openIntervalSec * 1000;
  }
  return cachedIntervalSec * 1000;
}

/** 低频刷新间隔配置；失败时沿用上一次缓存，不影响监控主链路 */
async function refreshConfig(now: number): Promise<void> {
  if (now - lastConfigRefreshAt < CONFIG_REFRESH_MS && lastConfigRefreshAt !== 0) return;
  try {
    const config = await loadDoTConfig();
    cachedIntervalSec = config.alert.intervalSec;
    cachedLateTime = config.alert.lateTime;
    lastConfigRefreshAt = now;
  } catch (err: any) {
    // 刷新失败也标记时间，避免异常时每 tick 重试刷错
    lastConfigRefreshAt = now;
    logger.error(`做T监控配置刷新失败，沿用上一次间隔: ${err?.message ?? err}`);
  }
}

/**
 * 执行一轮做T监控（防重入 + 动态间隔节流）
 */
async function tick() {
  if (running) return;

  const nowDate = new Date();
  const todayStr = formatDate(nowDate);
  if (!isTradingDay(todayStr) || !isTradingTime(nowDate)) {
    const skipKey = `${todayStr}_${isTradingDay(todayStr) ? 'non_session' : 'non_trading_day'}`;
    if (lastSkipKey !== skipKey) {
      logger.info(`做T监控：${skipKey} 非盘中执行时段，跳过执行`);
      lastSkipKey = skipKey;
    }
    return;
  }
  lastSkipKey = null;

  await refreshConfig(Date.now());

  const nowMs = nowDate.getTime();
  if (lastRunAt !== 0 && nowMs - lastRunAt < resolveEffectiveIntervalMs(nowDate)) {
    return;
  }

  running = true;
  lastRunAt = nowMs;
  try {
    // 先判做T记录（价格区间 + 尾盘决策），再判监听名单（目标价突破 + 背离）：
    // 串行保证同一 tick 内「每用户仅一条弹窗」的跨服务可见性，
    // 第二个服务能读到第一个服务刚写入的待弹窗行，避免同屏两条。
    await doTMonitorService.run(nowDate);
    await doTWatchQuoteService.run(nowDate);
  } catch (err: any) {
    logger.error(`做T监控异常: ${err?.message ?? err}`);
  } finally {
    running = false;
  }
}

/**
 * 启动做T监控调度器（进程内 setInterval，与网格监控调度器同模式）
 */
export function startDoTMonitorRunner() {
  if (timer) return;
  logger.info(`做T监控调度器已启动，基础心跳 ${TICK_MS / 1000}s（常规 ${DOT_ALERT_DEFAULTS.intervalSec}s/尾盘 ${DOT_ALERT_DEFAULTS.closeIntervalSec}s）`);
  // 启动后稍作延迟再首轮执行，避免与 DB 初始化/其它调度器抢资源
  setTimeout(() => {
    void tick();
  }, 10_000);
  timer = setInterval(() => {
    void tick();
  }, TICK_MS);
}

/**
 * 停止调度器（测试用）
 */
export function stopDoTMonitorRunner() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
