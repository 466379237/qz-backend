import { Hono } from 'hono';
import { memosController } from '../controllers/memos.controller.js';

/**
 * 备忘录路由
 */
export function registerMemosRoutes(app: Hono) {
  const router = new Hono();
  router.get('/', (c) => memosController.getList(c));
  router.post('/', (c) => memosController.create(c));
  router.put('/:id', (c) => memosController.update(c));
  router.delete('/:id', (c) => memosController.remove(c));
  app.route('/api/v1/memos', router);
}