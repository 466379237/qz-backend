import { Hono } from 'hono';
import { stockEvalController } from '../controllers/stockEval.controller.js';

/**
 * 股票测评路由（关注股票）
 */
export function registerStockEvalRoutes(app: Hono) {
  const router = new Hono();
  router.post('/ai-query', (c) => stockEvalController.aiQuery(c));
  router.get('/strategy-direction', (c) => stockEvalController.getStrategyDirection(c));
  app.route('/api/v1/investment/stocks', router);
}
