import { Hono } from 'hono';
import { aiModeController } from '../controllers/aiMode.controller.js';

/**
 * AI 模式路由（大模型 + Skills 调试台）
 */
export function registerAiModesRoutes(app: Hono) {
  const router = new Hono();

  router.get('/', (c) => aiModeController.getList(c));
  router.post('/', (c) => aiModeController.create(c));
  router.put('/:id', (c) => aiModeController.update(c));
  router.patch('/:id/toggle', (c) => aiModeController.toggle(c));
  router.delete('/:id', (c) => aiModeController.delete(c));
  router.post('/:id/run', (c) => aiModeController.run(c));
  router.get('/:id/runs', (c) => aiModeController.getRuns(c));
  router.get('/:id/usage-stats', (c) => aiModeController.getUsageStats(c));
  router.get('/runs/:runId', (c) => aiModeController.getRunById(c));
  router.post('/runs/:runId/cancel', (c) => aiModeController.cancelRun(c));

  app.route('/api/v1/ai-modes', router);
}
