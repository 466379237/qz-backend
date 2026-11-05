import { Hono } from 'hono';
import { aiWorkflowController } from '../controllers/aiWorkflow.controller.js';
import { superAdminMiddleware } from '../middleware/auth.middleware.js';

/**
 * AI 工作流灰度配置 + 只读注册表路由（拆解 T24 / T27）
 * 读：登录可见
 *   - GET /configs            灰度/执行参数
 *   - GET /workflows          工作流列表（瘦投影）
 *   - GET /workflows/:idOrKey 版本清单 + 选中版本节点/边
 *   - GET /runs               run 列表（瘦投影 + 分页）
 *   - GET /runs/:runId        run 详情 + step trace 瘦投影
 *   - GET /steps/:stepId      单节点详情（唯一读取 input/output JSON，32KB 截断）
 * 写：仅 SUPER_ADMIN
 *   - PUT /configs/:key
 * 注册表部分仅暴露 GET，无任何编辑/启停/删除/发布入口。
 */
export function registerAiWorkflowRoutes(app: Hono) {
  const router = new Hono();

  router.get('/configs', (c) => aiWorkflowController.getConfigs(c));
  router.put('/configs/:key', superAdminMiddleware, (c) => aiWorkflowController.updateConfig(c));

  // 静态路径在参数路径之前，避免 /workflows 被 /workflows/:idOrKey 吞掉
  router.get('/workflows', (c) => aiWorkflowController.getWorkflows(c));
  router.get('/workflows/:idOrKey', (c) => aiWorkflowController.getWorkflowDetail(c));
  router.get('/runs', (c) => aiWorkflowController.getRuns(c));
  router.get('/runs/:runId', (c) => aiWorkflowController.getRunDetail(c));
  router.get('/steps/:stepId', (c) => aiWorkflowController.getStepDetail(c));

  app.route('/api/v1/ai-workflows', router);
}
