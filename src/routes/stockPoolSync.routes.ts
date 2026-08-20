import { Hono } from 'hono';
import { stockPoolSyncController } from '../controllers/stockPoolSync.controller.js';
import { superAdminMiddleware } from '../middleware/auth.middleware.js';

/**
 * 股池跨账户同步路由（仅 SUPER_ADMIN）
 * POST /api/v1/stock-pool-sync/sync
 */
export function registerStockPoolSyncRoutes(app: Hono) {
  const router = new Hono();

  // 整组路由要求超级管理员
  router.use('*', superAdminMiddleware);

  router.post('/sync', (c) => stockPoolSyncController.sync(c));

  app.route('/api/v1/stock-pool-sync', router);
}
