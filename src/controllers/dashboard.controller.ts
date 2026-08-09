import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { dashboardService } from '../services/dashboard.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 首页聚合数据控制器
 */
export const dashboardController = {
  async getHoldings(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const holdings = await dashboardService.getDashboardHoldings(userId);
      return c.json(success(holdings));
    } catch (error: any) {
      logger.error('查询首页持仓失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getTodayTrades(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const trades = await dashboardService.getTodayTrades(userId);
      return c.json(success(trades));
    } catch (error: any) {
      logger.error('查询当天交易失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getWeeklyPlans(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const plans = await dashboardService.getDashboardWeeklyPlans(userId);
      return c.json(success(plans));
    } catch (error: any) {
      logger.error('查询首页周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async getSummary(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const summary = await dashboardService.getDashboardSummary(userId);
      return c.json(success(summary));
    } catch (error: any) {
      logger.error('查询仪表盘数据失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
