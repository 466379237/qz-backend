import { Hono } from 'hono';
import { monthlySectorController } from '../controllers/monthlySector.controller.js';

/**
 * 本月投资板块路由
 */
export function registerMonthlySectorRoutes(app: Hono) {
  const router = new Hono();

  // 查询某年月的已选板块
  router.get('/', (c) => monthlySectorController.getByMonth(c));
  // 概念板块热度列表（静态路由，置于参数化路由之前）
  router.get('/heat', (c) => monthlySectorController.heat(c));
  // 保存某年月的板块选择（替换式）
  router.put('/', (c) => monthlySectorController.save(c));

  app.route('/api/v1/monthly-sectors', router);
}