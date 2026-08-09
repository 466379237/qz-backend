import { Hono } from 'hono';
import { hotspotController } from '../controllers/hotspot.controller.js';

/**
 * 热点风向路由
 */
export function registerHotspotRoutes(app: Hono) {
  const router = new Hono();
  router.post('/ai-query', (c) => hotspotController.aiQuery(c));
  app.route('/api/v1/investment/hotspots', router);
}
