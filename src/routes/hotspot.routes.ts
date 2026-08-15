import { Hono } from 'hono';
import { hotspotController } from '../controllers/hotspot.controller.js';

/**
 * 热点风向路由
 */
export function registerHotspotRoutes(app: Hono) {
  const router = new Hono();
  router.get('/snapshot', (c) => hotspotController.snapshot(c));
  router.post('/ai-query', (c) => hotspotController.aiQuery(c));
  router.post('/weekly-analysis', (c) => hotspotController.weeklyAnalysis(c));
  app.route('/api/v1/investment/hotspots', router);
}
