import { Hono } from 'hono';
import { holdingController } from '../controllers/holding.controller.js';

/**
 * 持仓查询路由
 */
export function registerHoldingRoutes(app: Hono) {
  const holding = new Hono();

  // GET /api/holdings - 查询当前持仓
  holding.get('/', (c) => holdingController.getHoldings(c));

  // POST /api/holdings/sync-price - 同步所有持仓股票实时价格
  holding.post('/sync-price', (c) => holdingController.syncPrices(c));

  // GET /api/holdings/:stockCode/detail - 查询持仓详情（含交易记录、轮次信息、最高盈利、跌落）
  holding.get('/:stockCode/detail', (c) => holdingController.getHoldingDetail(c));

  // GET /api/holdings/:stockCode - 查询单只股票持仓
  holding.get('/:stockCode', (c) => holdingController.getHoldingByStock(c));

  app.route('/api/v1/holdings', holding);
}
