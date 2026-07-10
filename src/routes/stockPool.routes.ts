import { Hono } from 'hono';
import { stockPoolController } from '../controllers/stockPool.controller.js';

/**
 * 股池路由
 */
export function registerStockPoolRoutes(app: Hono) {
  const sp = new Hono();

  // GET /api/stockPool - 查询股池列表（分页）
  sp.get('/', (c) => stockPoolController.getList(c));

  // POST /api/stockPool - 创建股池记录
  sp.post('/', (c) => stockPoolController.create(c));

  // PUT /api/stockPool/:id - 更新股池记录
  sp.put('/:id', (c) => stockPoolController.update(c));

  // DELETE /api/stockPool/:id - 删除股池记录
  sp.delete('/:id', (c) => stockPoolController.delete(c));

  app.route('/api/v1/stockPool', sp);
}
