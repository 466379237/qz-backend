import { Hono } from 'hono';
import { aiWorkflowController } from '../controllers/aiWorkflow.controller.js';
import { aiWorkflowApprovalController } from '../controllers/aiWorkflowApproval.controller.js';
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
 *   - GET /audit-logs         操作审计列表（按工作流/时间/操作人/动作过滤）
 *   - GET /audit-logs/:id     审计单条详情
 *   - GET /workflows/:idOrKey/audit-logs  按工作流查审计
 * 写：仅 SUPER_ADMIN
 *   - PUT /configs/:key
 *   - POST /workflows                新建工作流（落 v1 草稿）
 *   - PUT  /workflows/:idOrKey/draft 保存草稿（不动 current_version_id；显式拒绝写已发布版本）
 *   - POST /workflows/:idOrKey/publish   发布：草稿 → PUBLISHED，旧线上版本 → ARCHIVED（E2）
 *   - POST /workflows/:idOrKey/rollback  回滚：只改 current_version_id 指向历史发布版本（E2）
 * 写接口不登记进 ai_tools（注册制只允许只读）。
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
  router.post('/workflows/:idOrKey/publish', superAdminMiddleware, (c) => aiWorkflowController.publishWorkflow(c));
  router.post('/workflows/:idOrKey/rollback', superAdminMiddleware, (c) => aiWorkflowController.rollbackWorkflow(c));
  // U2 诊断：草稿试运行（validate_only / live）+ 节点单测（同样两档）
  router.post('/workflows/:idOrKey/trial-run', superAdminMiddleware, (c) => aiWorkflowController.trialRun(c));
  router.post('/nodes/test', superAdminMiddleware, (c) => aiWorkflowController.testNode(c));
  router.get('/runs', (c) => aiWorkflowController.getRuns(c));
  router.get('/runs/:runId', (c) => aiWorkflowController.getRunDetail(c));
  // C-D4 续跑：路由不强制超管，控制器按「超管或触发人本人」判定
  router.post('/runs/:runId/resume', (c) => aiWorkflowController.resumeRun(c));
  router.get('/steps/:stepId', (c) => aiWorkflowController.getStepDetail(c));

  // C-F 人工确认：读（列表/详情）登录可见；批准/拒绝的权限口径由服务层判定（发起人不能自批 + 确认人范围）
  router.get('/approvals', (c) => aiWorkflowApprovalController.list(c));
  router.get('/approvals/:id', (c) => aiWorkflowApprovalController.detail(c));
  router.post('/approvals/:id/approve', (c) => aiWorkflowApprovalController.approve(c));
  router.post('/approvals/:id/reject', (c) => aiWorkflowApprovalController.reject(c));

  // U3 审计留痕：只读，登录可见（与其它读接口同口径；写动作本身已限 SUPER_ADMIN）
  router.get('/audit-logs', (c) => aiWorkflowController.listAuditLogs(c));
  router.get('/audit-logs/:id', (c) => aiWorkflowController.getAuditLog(c));
  router.get('/workflows/:idOrKey/audit-logs', (c) => aiWorkflowController.getWorkflowAuditLogs(c));

  app.route('/api/v1/ai-workflows', router);
}
