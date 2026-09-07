import { Hono } from 'hono';
import { hotspotController } from '../controllers/hotspot.controller.js';

/**
 * 热点风向路由
 */
export function registerHotspotRoutes(app: Hono) {
  const router = new Hono();
  router.get('/snapshot', (c) => hotspotController.snapshot(c));
  router.post('/ai-query', (c) => hotspotController.aiQuery(c));
  router.get('/weekly-analysis/latest', (c) => hotspotController.weeklyAnalysisLatest(c));
  router.post('/weekly-analysis', (c) => hotspotController.weeklyAnalysis(c));
  app.route('/api/v1/investment/hotspots', router);

  // 大盘广度关键公共接口（独立路径前缀，供盯盘/复盘/其他模块复用）
  const marketRouter = new Hono();
  marketRouter.get('/breadth', (c) => hotspotController.marketBreadth(c));
  marketRouter.post('/breadth/refresh', (c) => hotspotController.marketBreadthRefresh(c));
  app.route('/api/v1/investment/market', marketRouter);
}
