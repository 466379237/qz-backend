import { Hono } from 'hono';
import { stockLookupController } from '../controllers/stockLookup.controller.js';

/**
 * 股票查询路由
 * GET /api/v1/stocks/lookup?keyword=股票代码或名称 - 代码/名称互查（自动补全场景）
 * GET /api/v1/stocks/resolve?keyword=股票代码或名称 - 妙想优先权威解析（点确定后回填场景）
 */
export function registerStockLookupRoutes(app: Hono) {
  const sl = new Hono();
  sl.get('/lookup', (c) => stockLookupController.lookup(c));
  sl.get('/resolve', (c) => stockLookupController.resolve(c));
  app.route('/api/v1/stocks', sl);
}
