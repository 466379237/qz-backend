import { Hono } from 'hono';
import { homeController } from '../controllers/home.controller.js';

/**
 * 首页聚合数据路由
 */
export function registerHomeRoutes(app: Hono) {
  const router = new Hono();

  // GET /api/v1/home/overview - 首页聚合数据
  router.get('/overview', (c) => homeController.getOverview(c));

  app.route('/api/v1/home', router);
}
