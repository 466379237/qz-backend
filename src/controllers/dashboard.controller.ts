import { Context } from 'hono';
import { dashboardService } from '../services/dashboard.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 首页聚合数据控制器
 */
export const dashboardController = {
  /**
   * GET /api/dashboard/holdings
   * 首页持仓数据
   */
  async getHoldings(c: Context) {
    try {
      const holdings = await dashboardService.getDashboardHoldings();
      return c.json(success(holdings));
    } catch (error: any) {
      logger.error('查询首页持仓失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/dashboard/trades/today
   * 当天交易记录
   */
  async getTodayTrades(c: Context) {
    try {
      const trades = await dashboardService.getTodayTrades();
      return c.json(success(trades));
    } catch (error: any) {
      logger.error('查询当天交易失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/dashboard/weeklyPlans
   * 首页当前周计划
   */
  async getWeeklyPlans(c: Context) {
    try {
      const plans = await dashboardService.getDashboardWeeklyPlans();
      return c.json(success(plans));
    } catch (error: any) {
      logger.error('查询首页周计划失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/dashboard/summary
   * 仪表盘聚合数据
   */
  async getSummary(c: Context) {
    try {
      const summary = await dashboardService.getDashboardSummary();
      return c.json(success(summary));
    } catch (error: any) {
      logger.error('查询仪表盘数据失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
