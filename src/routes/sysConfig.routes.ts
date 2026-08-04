import { Hono } from 'hono';
import { sysConfigController } from '../controllers/sysConfig.controller.js';

/**
 * 系统配置路由
 */
export function registerSysConfigRoutes(app: Hono) {
  const router = new Hono();

  router.get('/', (c) => sysConfigController.getList(c));
  router.get('/key/:key', (c) => sysConfigController.getByKey(c));
  router.post('/', (c) => sysConfigController.create(c));
  router.put('/:id', (c) => sysConfigController.update(c));
  router.delete('/:id', (c) => sysConfigController.delete(c));
  router.patch('/:id/toggle', (c) => sysConfigController.toggle(c));

  app.route('/api/v1/sys-configs', router);
}
