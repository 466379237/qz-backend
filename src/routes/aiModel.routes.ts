import { Hono } from 'hono';
import { aiModelController } from '../controllers/aiModel.controller.js';

/**
 * AI 大模型配置路由
 */
export function registerAiModelsRoutes(app: Hono) {
  const router = new Hono();

  router.get('/', (c) => aiModelController.getList(c));
  router.post('/', (c) => aiModelController.create(c));
  router.put('/:id', (c) => aiModelController.update(c));
  router.patch('/:id/toggle', (c) => aiModelController.toggle(c));
  router.patch('/:id/default', (c) => aiModelController.setDefault(c));
  router.post('/:id/test', (c) => aiModelController.test(c));
  router.delete('/:id', (c) => aiModelController.delete(c));

  app.route('/api/v1/ai-models', router);
}
