import { Hono } from 'hono';
import { userController } from '../controllers/user.controller.js';
import { superAdminMiddleware } from '../middleware/auth.middleware.js';

/**
 * 用户管理路由（仅 SUPER_ADMIN）
 * GET    /api/v1/users
 * POST   /api/v1/users
 * PUT    /api/v1/users/:id
 * PUT    /api/v1/users/:id/password
 * DELETE /api/v1/users/:id
 */
export function registerUserRoutes(app: Hono) {
  const router = new Hono();

  // 整组路由要求超级管理员
  router.use('*', superAdminMiddleware);

  router.get('/', (c) => userController.getList(c));
  router.post('/', (c) => userController.create(c));
  // 重置密码须在 /:id 之前注册更具体路径
  router.put('/:id/password', (c) => userController.resetPassword(c));
  router.put('/:id', (c) => userController.update(c));
  router.delete('/:id', (c) => userController.delete(c));

  app.route('/api/v1/users', router);
}
