import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { gridTradingMonitorService } from '../services/gridTradingMonitor.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 首页网格交易监控控制器
 */
export const gridTradingMonitorController = {
  /**
   * GET /api/v1/grid-trading-monitor/signals
   * 查询当前用户的网格监控信号；?triggerOnly=0 时返回全部监控标的（默认仅返回触发股票）
   */
  async getSignals(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const triggerParam = c.req.query('triggerOnly');
      const triggerOnly = triggerParam === undefined || triggerParam === null || triggerParam === '' ? true : triggerParam !== '0';
      const data = await gridTradingMonitorService.getSignals(userId, triggerOnly);
      return c.json(success(data));
    } catch (error: any) {
      logger.error('查询网格交易监控信号失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};