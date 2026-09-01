import { Hono } from 'hono';
import { strategyController } from '../controllers/strategy.controller.js';

/**
 * 战法管理路由
 * 注意：静态路由（/performance）必须注册在参数路由（/:id）之前，避免路径冲突
 */
export function registerStrategyRoutes(app: Hono) {
  const strategy = new Hono();

  // GET /api/v1/strategies - 战法列表（?enabled=true/false）
  strategy.get('/', (c) => strategyController.list(c));

  // GET /api/v1/strategies/performance - 绩效统计（?strategyId= 可选）
  strategy.get('/performance', (c) => strategyController.performance(c));

  // POST /api/v1/strategies - 新增战法
  strategy.post('/', (c) => strategyController.create(c));

  // PUT /api/v1/strategies/rounds/:roundId/strategy - 轮次归因设置/清空
  strategy.put('/rounds/:roundId/strategy', (c) => strategyController.assignRoundStrategy(c));

  // PUT /api/v1/strategies/:id - 编辑战法
  strategy.put('/:id', (c) => strategyController.update(c));

  // DELETE /api/v1/strategies/:id - 删除战法（软删，内置不可删）
  strategy.delete('/:id', (c) => strategyController.remove(c));

  // PATCH /api/v1/strategies/:id/status - 启用/停用
  strategy.patch('/:id/status', (c) => strategyController.toggleStatus(c));

  app.route('/api/v1/strategies', strategy);
}
