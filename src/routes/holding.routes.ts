import { Hono } from 'hono';
import { holdingController } from '../controllers/holding.controller.js';

/**
 * 持仓查询路由
 */
export function registerHoldingRoutes(app: Hono) {
  const holding = new Hono();

  // GET /api/holdings - 查询当前持仓
  holding.get('/', (c) => holdingController.getHoldings(c));

  // GET /api/holdings/:stockCode - 查询单只股票持仓
  holding.get('/:stockCode', (c) => holdingController.getHoldingByStock(c));

  app.route('/api/v1/holdings', holding);
}
