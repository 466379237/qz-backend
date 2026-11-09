import { gridTradingMonitorService } from '../../services/gridTradingMonitor.service.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * 网格交易监控任务
 *
 * 原 gridTradingMonitorRunner：60s 心跳 + 交易日/盘中门禁 + 60s 节流。
 * 现在「节流」直接由 intervalMs 表达，门禁由调度器统一判断。
 */
export const gridTradingMonitorTask: SchedulerTask = {
  key: 'grid-monitor',
  name: '网格交易监控',
  intervalMs: 60_000,
  gate: 'trading',
  initialDelayMs: 8_000,
  lockTtlMs: 2 * 60 * 1000,
  async run() {
    await gridTradingMonitorService.run();
  },
};
