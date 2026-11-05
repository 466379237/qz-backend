import { Hono } from 'hono';
import { aiWorkflowController } from '../controllers/aiWorkflow.controller.js';
import { superAdminMiddleware } from '../middleware/auth.middleware.js';

/**
 * AI 工作流灰度配置路由（拆解 T24）
 * 读：GET /api/v1/ai-workflows/configs（登录可见，便于只读核对）
 * 写：PUT /api/v1/ai-workflows/configs/:key（仅 SUPER_ADMIN）
 */
export function registerAiWorkflowRoutes(app: Hono) {
  const router = new Hono();

  router.get('/configs', (c) => aiWorkflowController.getConfigs(c));
  router.put('/configs/:key', superAdminMiddleware, (c) => aiWorkflowController.updateConfig(c));

  app.route('/api/v1/ai-workflows', router);
}
