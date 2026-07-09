import { Hono } from 'hono';
import { dashboardController } from '../controllers/dashboard.controller.js';

/**
 * 首页聚合数据路由（v1.1）
 */
export function registerDashboardRoutes(app: Hono) {
  const dashboard = new Hono();

  // GET /api/dashboard/holdings - 首页持仓数据
  dashboard.get('/holdings', (c) => dashboardController.getHoldings(c));

  // GET /api/dashboard/trades/today - 当天交易记录
  dashboard.get('/trades/today', (c) => dashboardController.getTodayTrades(c));

  // GET /api/dashboard/weeklyPlans - 首页当前周计划
  dashboard.get('/weeklyPlans', (c) => dashboardController.getWeeklyPlans(c));

  // GET /api/dashboard/summary - 仪表盘聚合
  dashboard.get('/summary', (c) => dashboardController.getSummary(c));

  app.route('/api/v1/dashboard', dashboard);
}
