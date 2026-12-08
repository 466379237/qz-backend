import { logger } from '../../utils/logger.js';
import { watchlistParamRefreshService } from '../../services/watchlistParamRefresh.service.js';
import type { SchedulerTask } from '../scheduler.js';

/**
 * 关注股参数刷新任务
 *
 * 交易日收盘后（15:00）刷新全部用户 WATCHING 关注股的收盘参数，
 * 并按「换手率相对自身 20 日均值放大 / 近期热门板块」判定趋势。
 *
 * 为什么 gate 用 always：
 *   调度器的 trading 门禁是 09:30–11:30 / 13:00–15:00（左闭右开），15:00 整点后即不再调度；
 *   本任务恰恰要在收盘后执行，因此把交易日与时间判断放在服务内部（refreshAllUsersIfStale）。
 */
export const watchlistParamRefreshTask: SchedulerTask = {
  key: 'watchlist-param-refresh',
  name: '关注股参数刷新',
  intervalMs: 5 * 60_000,
  gate: 'always',
  initialDelayMs: 15_000,
  lockTtlMs: 10 * 60_000,
  async run(now) {
    const summary = await watchlistParamRefreshService.refreshAllUsersIfStale(now);
    if (summary.refreshed > 0) {
      logger.info(
        `关注股参数刷新任务完成: users=${summary.users}, refreshed=${summary.refreshed}, `
          + `updated=${summary.updated}, trend=${summary.trendCount}, skipped=${summary.skipped}`,
      );
    }
  },
};
