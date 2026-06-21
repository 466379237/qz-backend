import { Hono } from 'hono';
import { tradeController } from '../controllers/trade.controller.js';

/**
 * 交易记录路由
 */
export function registerTradeRoutes(app: Hono) {
  const trade = new Hono();

  // GET /api/trades - 交易列表（分页+筛选）
  trade.get('/', (c) => tradeController.getTrades(c));

  // POST /api/trades - 手动创建交易
  trade.post('/', (c) => tradeController.createTrade(c));

  // PUT /api/trades/:id - 修改交易
  trade.put('/:id', (c) => tradeController.updateTrade(c));

  // DELETE /api/trades/:id - 逻辑删除
  trade.delete('/:id', (c) => tradeController.deleteTrade(c));

  app.route('/api/v1/trades', trade);
}
