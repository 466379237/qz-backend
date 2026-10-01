import { Hono } from 'hono';
import { gridTradingMonitorController } from '../controllers/gridTradingMonitor.controller.js';

/**
 * 首页网格交易监控路由
 */
export function registerGridTradingMonitorRoutes(app: Hono) {
  const router = new Hono();

  // GET /api/v1/grid-trading-monitor/signals - 网格监控信号
  router.get('/signals', (c) => gridTradingMonitorController.getSignals(c));

  app.route('/api/v1/grid-trading-monitor', router);
}