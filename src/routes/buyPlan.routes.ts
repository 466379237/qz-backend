/**
 * 买入计划 / 基线路由
 */
import { Hono } from 'hono';
import { buyPlanController } from '../controllers/buyPlan.controller.js';

export function registerBuyPlanRoutes(app: Hono) {
  const op = new Hono();

  // POST /api/v1/buy-plans - 创建买入计划
  op.post('/', (c) => buyPlanController.create(c));

  // GET /api/v1/buy-plans - 列表
  op.get('/', (c) => buyPlanController.list(c));

  // POST /api/v1/buy-plans/detect - 导入后的增量/违纪检测（幂等，须在 /:id 之前）
  op.post('/detect', (c) => buyPlanController.detect(c));

  // GET /api/v1/buy-plans/baseline - 查基数（须在 /:id 之前）
  op.get('/baseline', (c) => buyPlanController.getBaseline(c));

  // POST /api/v1/buy-plans/baseline/reset - 手动转基数（须在 /:id 之前）
  op.post('/baseline/reset', (c) => buyPlanController.resetBaseline(c));

  // GET /api/v1/buy-plans/share-quantity - 持股数量三类口径（须在 /:id 之前）
  op.get('/share-quantity', (c) => buyPlanController.getShareQuantity(c));

  // POST /api/v1/buy-plans/baseline/convert - 做T数转基数（单条/批量，须在 /:id 之前）
  op.post('/baseline/convert', (c) => buyPlanController.convertDoTToBaseline(c));

  // PATCH /api/v1/buy-plans/:id - 撤销 / 改备注
  op.patch('/:id', (c) => buyPlanController.update(c));

  app.route('/api/v1/buy-plans', op);
}
