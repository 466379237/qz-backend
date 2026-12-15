import { Hono } from 'hono';
import { investmentEventController } from '../controllers/investmentEvent.controller.js';

/**
 * 投资关注事件路由
 */
export function registerInvestmentEventRoutes(app: Hono) {
  const router = new Hono();
  router.get('/', (c) => investmentEventController.getList(c));
  router.post('/batch', (c) => investmentEventController.batchCreate(c));
  // by-stock 需注册在 /:id 之前，避免 6 位代码被当作 id 匹配
  router.get('/by-stock/:stockCode', (c) => investmentEventController.getByStock(c));
  router.post('/', (c) => investmentEventController.create(c));
  router.get('/:id/analyses', (c) => investmentEventController.getAnalyses(c));
  router.get('/:id/analyses/:versionId', (c) => investmentEventController.getAnalysisVersion(c));
  router.put('/:id/impact-assessment', (c) => investmentEventController.applyImpactAssessment(c));
  router.post('/:id/ai-eval', (c) => investmentEventController.aiEval(c));
  router.get('/:id', (c) => investmentEventController.getById(c));
  router.put('/:id', (c) => investmentEventController.update(c));
  router.delete('/:id', (c) => investmentEventController.remove(c));
  app.route('/api/v1/investment/events', router);
}
