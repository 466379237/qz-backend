import { logger } from '../../utils/logger.js';
import { doTMonitorService } from '../../services/doTMonitor.service.js';
import { doTWatchQuoteService } from '../../services/doTWatchQuote.service.js';
import { loadDoTConfig } from '../../services/doTConfig.service.js';
import { DOT_ALERT_DEFAULTS } from '../../constants/doTParams.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * 做T盘中监控任务
 *
 * 原 doTMonitorRunner：10s 基础心跳，按当前时刻动态节流
 *   - 尾盘（do_t_late_time 后）10s
 *   - 开盘前 15 分钟（09:30-09:45）30s 降噪
 *   - 其余取配置 do_t_alert_interval_sec（默认 15s）
 * 收口后动态间隔交给 resolveIntervalMs，调度器按返回值决定下一轮时点。
 */

/** 配置最多 60s 回源一次，避免每轮打 sys_configs */
const CONFIG_REFRESH_MS = 60_000;
/** 开盘后前 15 分钟降噪截止（09:45） */
const OPEN_QUIET_END = 9 * 60 + 45;

let cachedIntervalSec: number = DOT_ALERT_DEFAULTS.intervalSec;
let cachedLateTime: string = DOT_ALERT_DEFAULTS.lateTime;
let lastConfigRefreshAt = 0;

/** HH:mm 转当日分钟数，非法返回 null */
function hhmmToMinutes(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

/** 当前时刻的有效轮询间隔（毫秒） */
function resolveIntervalMs(now: Date): number {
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

/** 低频回源配置；失败沿用上一次缓存，不影响监控主链路 */
async function refreshConfig(nowMs: number): Promise<void> {
  if (lastConfigRefreshAt !== 0 && nowMs - lastConfigRefreshAt < CONFIG_REFRESH_MS) return;
  lastConfigRefreshAt = nowMs;
  try {
    const config = await loadDoTConfig();
    cachedIntervalSec = config.alert.intervalSec;
    cachedLateTime = config.alert.lateTime;
  } catch (err: any) {
    logger.error(`做T监控配置刷新失败，沿用上一次间隔: ${err?.message ?? err}`);
  }
}

export const doTMonitorTask: SchedulerTask = {
  key: 'dot-monitor',
  name: '做T盘中监控',
  intervalMs: DOT_ALERT_DEFAULTS.intervalSec * 1000,
  gate: 'trading',
  initialDelayMs: 10_000,
  lockTtlMs: 60 * 1000,
  resolveIntervalMs,
  async run(now) {
    await refreshConfig(Date.now());
    // 串行：先判做T记录，再判监听名单，保证同一 tick 内「每用户仅一条弹窗」的跨服务可见性
    await doTMonitorService.run(now);
    await doTWatchQuoteService.run(now);
  },
};
