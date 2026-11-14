import { Hono } from 'hono';
import { preTradeReviewController } from '../controllers/preTradeReview.controller.js';
import { superAdminMiddleware } from '../middleware/auth.middleware.js';

/**
 * 交易前复习路由
 * GET    /api/v1/pre-trade-reviews/status             登录用户
 * POST   /api/v1/pre-trade-reviews/read               登录用户
 * GET    /api/v1/pre-trade-reviews/items              登录用户（ADMIN 只读）
 * POST   /api/v1/pre-trade-reviews/items              SUPER_ADMIN
 * PUT    /api/v1/pre-trade-reviews/items/:id          SUPER_ADMIN
 * PATCH  /api/v1/pre-trade-reviews/items/:id/toggle   SUPER_ADMIN
 * DELETE /api/v1/pre-trade-reviews/items/:id          SUPER_ADMIN
 */
export function registerPreTradeReviewRoutes(app: Hono) {
  const router = new Hono();

  // 静态路径先于参数路径注册，避免被 /:id 之类吞掉
  router.get('/status', (c) => preTradeReviewController.status(c));
  router.post('/read', (c) => preTradeReviewController.read(c));

  // 读接口只要求登录（ADMIN 可查看）；写接口逐个挂 SUPER_ADMIN 中间件
  router.get('/items', (c) => preTradeReviewController.listItems(c));
  router.post('/items', superAdminMiddleware, (c) => preTradeReviewController.createItem(c));
  router.put('/items/:id', superAdminMiddleware, (c) => preTradeReviewController.updateItem(c));
  router.patch('/items/:id/toggle', superAdminMiddleware, (c) => preTradeReviewController.toggleItem(c));
  router.delete('/items/:id', superAdminMiddleware, (c) => preTradeReviewController.deleteItem(c));

  app.route('/api/v1/pre-trade-reviews', router);
}
