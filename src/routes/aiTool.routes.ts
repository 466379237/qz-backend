import { Hono } from 'hono';
import { aiToolController } from '../controllers/aiTool.controller.js';

/**
 * 只读工具注册表路由
 * Hono 铁律：静态路径注册在 /:key 之前；本批只有列表与详情两个只读接口。
 */
export function registerAiToolRoutes(app: Hono) {
  const router = new Hono();

  router.get('/', (c) => aiToolController.getList(c));
  router.get('/:key', (c) => aiToolController.getDetail(c));

  app.route('/api/v1/ai/tools', router);
}
