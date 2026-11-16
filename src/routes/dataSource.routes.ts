import { Hono } from 'hono';
import { dataSourceController } from '../controllers/dataSource.controller.js';
import { superAdminMiddleware } from '../middleware/auth.middleware.js';

/**
 * 数据源管理路由
 * 读接口 JWT 用户可看；写接口（增/改/启停/删/测试）仅 SUPER_ADMIN。
 */
export function registerDataSourceRoutes(app: Hono) {
  const router = new Hono();

  router.get('/', (c) => dataSourceController.getList(c));

  // 目录与全部写操作：仅超级管理员
  router.get('/catalog', superAdminMiddleware, (c) => dataSourceController.getCatalog(c));
  router.post('/', superAdminMiddleware, (c) => dataSourceController.create(c));
  router.put('/:id', superAdminMiddleware, (c) => dataSourceController.update(c));
  router.patch('/:id/toggle', superAdminMiddleware, (c) => dataSourceController.toggle(c));
  router.delete('/:id', superAdminMiddleware, (c) => dataSourceController.remove(c));
  router.post('/:id/test', superAdminMiddleware, (c) => dataSourceController.test(c));

  app.route('/api/v1/data-sources', router);
}
