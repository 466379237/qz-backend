import { Hono } from 'hono';
import { aiWorkflowController } from '../controllers/aiWorkflow.controller.js';
import { superAdminMiddleware } from '../middleware/auth.middleware.js';

/**
 * AI 工作流灰度配置 + 只读注册表 + 编辑器（E1 画布/草稿）路由
 * 读：登录可见
 *   - GET /configs            灰度/执行参数
 *   - GET /meta               编辑器元数据（节点闭集 / config 键白名单 / tool_key 清单）
 *   - GET /workflows          工作流列表（瘦投影 + 草稿版本号）
 *   - GET /workflows/:idOrKey 版本清单 + 选中版本节点/边
 *   - GET /workflows/:idOrKey/draft 当前草稿
 *   - GET /runs               run 列表（瘦投影 + 分页）
 *   - GET /runs/:runId        run 详情 + step trace 瘦投影
 *   - GET /steps/:stepId      单节点详情（唯一读取 input/output JSON，32KB 截断）
 * 写：仅 SUPER_ADMIN
 *   - PUT /configs/:key
 *   - POST /workflows                新建工作流（落 v1 草稿）
 *   - PUT  /workflows/:idOrKey/draft 保存草稿（不动 current_version_id）
 * 发布/回滚属于 E2，尚未开放；写接口不登记进 ai_tools（注册制只允许只读）。
 */
export function registerAiWorkflowRoutes(app: Hono) {
  const router = new Hono();

  router.get('/configs', (c) => aiWorkflowController.getConfigs(c));
  router.put('/configs/:key', superAdminMiddleware, (c) => aiWorkflowController.updateConfig(c));

  router.get('/meta', (c) => aiWorkflowController.getEditorMeta(c));

  // 静态路径在参数路径之前，避免 /workflows 被 /workflows/:idOrKey 吞掉
  router.get('/workflows', (c) => aiWorkflowController.getWorkflows(c));
  router.post('/workflows', superAdminMiddleware, (c) => aiWorkflowController.createWorkflow(c));
  router.get('/workflows/:idOrKey', (c) => aiWorkflowController.getWorkflowDetail(c));
  router.get('/workflows/:idOrKey/draft', (c) => aiWorkflowController.getDraft(c));
  router.put('/workflows/:idOrKey/draft', superAdminMiddleware, (c) => aiWorkflowController.saveDraft(c));
  router.get('/runs', (c) => aiWorkflowController.getRuns(c));
  router.get('/runs/:runId', (c) => aiWorkflowController.getRunDetail(c));
  router.get('/steps/:stepId', (c) => aiWorkflowController.getStepDetail(c));

  app.route('/api/v1/ai-workflows', router);
}
