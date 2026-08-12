import { Hono } from 'hono';
import { investmentEventController } from '../controllers/investmentEvent.controller.js';

/**
 * 投资关注事件路由
 */
export function registerInvestmentEventRoutes(app: Hono) {
  const router = new Hono();
  router.get('/', (c) => investmentEventController.getList(c));
  router.post('/batch', (c) => investmentEventController.batchCreate(c));
  router.get('/:id', (c) => investmentEventController.getById(c));
  router.post('/', (c) => investmentEventController.create(c));
  router.put('/:id', (c) => investmentEventController.update(c));
  router.delete('/:id', (c) => investmentEventController.remove(c));
  router.post('/:id/ai-eval', (c) => investmentEventController.aiEval(c));
  app.route('/api/v1/investment/events', router);
}
