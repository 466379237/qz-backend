import { Hono } from 'hono';
import { strategyController } from '../controllers/strategy.controller.js';
import { strategyTestController } from '../controllers/strategyTest.controller.js';

/**
 * 战法管理路由
 * 注意：静态路由（/performance、/test-compare）必须注册在参数路由（/:id）之前，避免路径冲突
 */
export function registerStrategyRoutes(app: Hono) {
  const strategy = new Hono();

  // GET /api/v1/strategies - 战法列表（?enabled=true/false）
  strategy.get('/', (c) => strategyController.list(c));

  // GET /api/v1/strategies/performance - 绩效统计（?strategyId= 可选）
  strategy.get('/performance', (c) => strategyController.performance(c));

  // POST /api/v1/strategies/test-compare - 多战法批量对比（静态路径，必须在 /:id 前）
  strategy.post('/test-compare', (c) => strategyTestController.runCompare(c));

  // POST /api/v1/strategies/test-compare-stream - 多战法逐个执行（SSE 进度）
  strategy.post('/test-compare-stream', (c) => strategyTestController.runCompareStream(c));

  // 测试模版 CRUD（:id 下挂子路径，放在 /:id 参数路由前）
  strategy.get('/:id/test-templates', (c) => strategyTestController.listTemplates(c));
  strategy.post('/:id/test-templates', (c) => strategyTestController.createTemplate(c));
  strategy.put('/:id/test-templates/:templateId', (c) => strategyTestController.updateTemplate(c));
  strategy.delete('/:id/test-templates/:templateId', (c) => strategyTestController.removeTemplate(c));

  // POST /api/v1/strategies/:id/test - 单战法测试
  strategy.post('/:id/test', (c) => strategyTestController.runTest(c));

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
