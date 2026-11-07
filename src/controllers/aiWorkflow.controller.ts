import { Context } from 'hono';
import { success, fail, paginated } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import {
  getWorkflowConfigs,
  updateWorkflowConfig,
  WorkflowConfigError,
} from '../modules/ai-workflow/rollout.service.js';
import { aiWorkflowRegistryService } from '../services/aiWorkflowRegistry.service.js';
import { aiWorkflowRunService } from '../services/aiWorkflowRun.service.js';
import { aiWorkflowAuthoringService } from '../services/aiWorkflowAuthoring.service.js';
import { aiWorkflowAuditService } from '../services/aiWorkflowAudit.service.js';
import { aiWorkflowDiagnosticsService } from '../services/aiWorkflowDiagnostics.service.js';
import { WorkflowError } from '../modules/ai-workflow/types.js';
import { resumeWorkflowRun } from '../modules/ai-workflow/engine.js';

/** 列表 pageSize 上限，避免前端一次拉全表 */
const MAX_PAGE_SIZE = 100;

/** 引擎错误 → 统一响应：把 errorCode 放进 message，前端/验收脚本能直接看到 INVALID_DEFINITION */
function failFromWorkflowError(error: unknown) {
  if (error instanceof WorkflowError) {
    return fail(error.code, `[${error.errorCode}] ${error.message}`);
  }
  return null;
}

/**
 * AI 工作流灰度/执行参数配置控制器（拆解 T24）
 * 读：登录即可；写：仅 SUPER_ADMIN（路由层用 superAdminMiddleware 拦住）。
 * 值只走 sys_configs，不接受任何代码/表达式类配置。
 */
export const aiWorkflowController = {
  /** GET /api/v1/ai-workflows/configs —— 8 个 key 的当前值与默认值 */
  async getConfigs(c: Context) {
    try {
      return c.json(success(await getWorkflowConfigs()));
    } catch (error: any) {
      logger.error('查询 AI 工作流配置失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /api/v1/ai-workflows/configs/:key —— 写后读回，立即生效（无缓存，AC-12） */
  async updateConfig(c: Context) {
    const key = String(c.req.param('key') ?? '').trim();
    if (!key) return c.json(fail(1001, '配置项不能为空'));

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(fail(1001, '请求体必须是 JSON'));
    }

    const value = body?.value ?? body?.configValue;
    if (value === undefined || value === null) {
      return c.json(fail(1001, '缺少配置值 value'));
    }

    try {
      const written = await updateWorkflowConfig(key, value);
      return c.json(success(written));
    } catch (error: any) {
      if (error instanceof WorkflowConfigError) {
        return c.json(fail(1001, error.message));
      }
      logger.error(`更新 AI 工作流配置失败(${key}):`, error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  // ------------------------------------------------------------- 只读注册表（T27~T29）

  /** GET /api/v1/ai-workflows/workflows —— 工作流列表（瘦投影） */
  async getWorkflows(c: Context) {
    try {
      return c.json(success(await aiWorkflowRegistryService.listWorkflows()));
    } catch (error: any) {
      logger.error('查询 AI 工作流列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-workflows/workflows/:idOrKey?versionId= —— 版本清单 + 选中版本节点/边 */
  async getWorkflowDetail(c: Context) {
    try {
      const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
      if (!idOrKey) return c.json(fail(1001, '工作流标识不能为空'));
      const versionIdRaw = c.req.query('versionId');
      const versionId = versionIdRaw ? Number(versionIdRaw) : undefined;
      if (versionIdRaw && !Number.isFinite(versionId)) return c.json(fail(1001, 'versionId 必须是数字'));
      const detail = await aiWorkflowRegistryService.getWorkflowDetail(idOrKey, versionId);
      if (!detail) return c.json(fail(1005, '工作流不存在'));
      return c.json(success(detail));
    } catch (error: any) {
      logger.error('查询 AI 工作流详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-workflows/runs —— run 列表（瘦投影 + 分页） */
  async getRuns(c: Context) {
    try {
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const rawPageSize = parseInt(c.req.query('pageSize') || '20', 10) || 20;
      const pageSize = Math.min(Math.max(1, rawPageSize), MAX_PAGE_SIZE);
      const workflowIdRaw = c.req.query('workflowId');
      const workflowId = workflowIdRaw ? Number(workflowIdRaw) : undefined;
      if (workflowIdRaw && !Number.isFinite(workflowId)) return c.json(fail(1001, 'workflowId 必须是数字'));

      const { list, total } = await aiWorkflowRunService.listRunsLean({
        page,
        pageSize,
        workflowId,
        status: c.req.query('status') || undefined,
        bizKey: c.req.query('bizKey') || undefined,
      });
      return c.json(paginated(list, total, page, pageSize));
    } catch (error: any) {
      logger.error('查询 AI 工作流执行记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-workflows/runs/:runId —— run 详情 + step trace 瘦投影（按 seq/attempt） */
  async getRunDetail(c: Context) {
    try {
      const runId = Number(c.req.param('runId'));
      if (!Number.isFinite(runId) || runId <= 0) return c.json(fail(1001, 'runId 不合法'));
      const run = await aiWorkflowRunService.getRunById(runId);
      if (!run) return c.json(fail(1005, '执行记录不存在'));
      const steps = await aiWorkflowRunService.getRunStepsLean(runId);
      return c.json(success({ run, steps }));
    } catch (error: any) {
      logger.error('查询 AI 工作流执行详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/ai-workflows/runs/:runId/resume —— 续跑（C-D4）
   * 权限：SUPER_ADMIN，或该 run 的触发人本人（自助续跑）；
   * 状态：仅 INTERRUPTED / FAILED / WAITING_APPROVAL（引擎内二次校验）。
   * C-B4：引擎会先恢复 ai_workflow_run_vars，再跳过已 SUCCESS 的节点。
   */
  async resumeRun(c: Context) {
    const runId = Number(c.req.param('runId'));
    if (!Number.isFinite(runId) || runId <= 0) return c.json(fail(1001, 'runId 不合法'));
    const user = c.get('user');
    try {
      const run = await aiWorkflowRunService.getRunById(runId);
      if (!run) return c.json(fail(1005, '执行记录不存在'));
      const isSuper = user?.role === 'SUPER_ADMIN';
      const isOwner = Number(run.triggerUserId) === Number(user?.id ?? 0);
      if (!isSuper && !isOwner) {
        return c.json(fail(1004, '无权限续跑该执行（仅超级管理员或触发人可操作）'));
      }
      const outcome = await resumeWorkflowRun(runId);
      logger.info(`[ai-workflow] 续跑完成: runId=${runId}, status=${outcome.status}, by=${user?.id}`);
      return c.json(success(outcome));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('续跑 AI 工作流失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-workflows/steps/:stepId —— 单节点详情（唯一读取 input/output JSON 的接口，32KB 截断） */
  async getStepDetail(c: Context) {
    try {
      const stepId = Number(c.req.param('stepId'));
      if (!Number.isFinite(stepId) || stepId <= 0) return c.json(fail(1001, 'stepId 不合法'));
      const detail = await aiWorkflowRunService.getStepDetail(stepId);
      if (!detail) return c.json(fail(1005, '节点执行记录不存在'));
      return c.json(success(detail));
    } catch (error: any) {
      logger.error('查询 AI 工作流节点详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  // ------------------------------------------------------------- 编辑器（E1：画布 + 草稿）

  /** GET /api/v1/ai-workflows/meta —— 节点类型 / config 键白名单 / rule handler / 可用 tool_key */
  async getEditorMeta(c: Context) {
    try {
      return c.json(success(await aiWorkflowAuthoringService.getEditorMeta()));
    } catch (error: any) {
      logger.error('查询 AI 工作流编辑元数据失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-workflows/workflows —— 新建工作流（同时落 v1 草稿，不设 currentVersionId） */
  async createWorkflow(c: Context) {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(fail(1001, '请求体必须是 JSON'));
    }
    const user = c.get('user');
    try {
      const result = await aiWorkflowAuthoringService.createWorkflow(
        {
          workflowKey: body?.workflowKey,
          workflowName: body?.workflowName,
          description: body?.description,
          bizScene: body?.bizScene,
          definition: body?.definition,
        },
        Number(user?.id ?? 0),
      );
      logger.info(`[ai-workflow] 新建工作流: key=${result.workflowKey}, versionId=${result.versionId}, by=${user?.id}`);
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('新建 AI 工作流失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-workflows/workflows/:idOrKey/draft —— 当前草稿（无草稿返回 draft=null） */
  async getDraft(c: Context) {
    try {
      const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
      if (!idOrKey) return c.json(fail(1001, '工作流标识不能为空'));
      const result = await aiWorkflowAuthoringService.getDraft(idOrKey);
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('查询 AI 工作流草稿失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /api/v1/ai-workflows/workflows/:idOrKey/draft —— 保存草稿（只写 DRAFT 版本，不动 currentVersionId） */
  async saveDraft(c: Context) {
    const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
    if (!idOrKey) return c.json(fail(1001, '工作流标识不能为空'));

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(fail(1001, '请求体必须是 JSON'));
    }
    if (!body || typeof body !== 'object' || body.definition === undefined) {
      return c.json(fail(1001, '缺少 definition'));
    }

    const user = c.get('user');
    try {
      const result = await aiWorkflowAuthoringService.saveDraft(
        idOrKey,
        { definition: body.definition, remark: body.remark, versionId: body.versionId },
        Number(user?.id ?? 0),
      );
      logger.info(
        `[ai-workflow] 草稿保存: key=${result.workflowKey}, versionNo=${result.versionNo}, ` +
        `nodes=${result.nodeCount}, edges=${result.edgeCount}, by=${user?.id}`,
      );
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('保存 AI 工作流草稿失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  // ------------------------------------------------------------- 发布 / 回滚（E2）

  /** POST /api/v1/ai-workflows/workflows/:idOrKey/publish —— 草稿转 PUBLISHED 并切换 current_version_id */
  async publishWorkflow(c: Context) {
    const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
    if (!idOrKey) return c.json(fail(1001, '工作流标识不能为空'));
    const user = c.get('user');
    try {
      const result = await aiWorkflowAuthoringService.publishWorkflow(idOrKey, Number(user?.id ?? 0));
      logger.info(
        `[ai-workflow] 发布: key=${result.workflowKey}, v${result.publishedVersionNo} ` +
        `(替换 v${result.archivedVersionNo ?? '无'}), enabled=${result.enabled}, by=${user?.id}`,
      );
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('发布 AI 工作流失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/ai-workflows/workflows/:idOrKey/trial-run —— 草稿试运行（U2）
   * mode=validate_only：只校验不调模型、不落 run（校验失败也返回 200 + errors[]）
   * mode=live：真调模型，run_scene=TRIAL，业务写强制 propose
   */
  async trialRun(c: Context) {
    const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
    if (!idOrKey) return c.json(fail(1001, '工作流标识不能为空'));

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(fail(1001, '请求体必须是 JSON'));
    }
    if (body !== null && body !== undefined && typeof body !== 'object') {
      return c.json(fail(1001, '请求体必须是对象'));
    }
    if (body?.mode !== undefined && body.mode !== 'validate_only' && body.mode !== 'live') {
      return c.json(fail(1001, "mode 只能是 'validate_only' 或 'live'"));
    }

    const user = c.get('user');
    try {
      const result = await aiWorkflowDiagnosticsService.trialRun(idOrKey, body ?? {}, Number(user?.id ?? 0));
      if ((result as any).mode === 'live') {
        const outcome = (result as any).outcome;
        logger.info(
          `[ai-workflow] 试运行: key=${idOrKey}, runNo=${outcome?.runNo}, status=${outcome?.status}, ` +
          `llmCalls=${outcome?.metrics?.llmCalls ?? 0}, by=${user?.id}`,
        );
      }
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('AI 工作流试运行失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/ai-workflows/nodes/test —— 单节点单测（U2）
   * mode=validate_only：llm 节点跳过模型调用；mode=live：真调模型
   * 两种情况都不写业务表（写节点强制 propose），也不落 run/step 记录
   */
  async testNode(c: Context) {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(fail(1001, '请求体必须是 JSON'));
    }
    if (body?.mode !== undefined && body.mode !== 'validate_only' && body.mode !== 'live') {
      return c.json(fail(1001, "mode 只能是 'validate_only' 或 'live'"));
    }

    const user = c.get('user');
    try {
      return c.json(success(await aiWorkflowDiagnosticsService.testNode(body ?? {}, Number(user?.id ?? 0))));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('AI 工作流节点单测失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-workflows/workflows/:idOrKey/rollback —— 只把 current_version_id 指回历史发布版本 */
  async rollbackWorkflow(c: Context) {
    const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
    if (!idOrKey) return c.json(fail(1001, '工作流标识不能为空'));

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(fail(1001, '请求体必须是 JSON（需指定 versionId 或 versionNo）'));
    }
    const versionId = body?.versionId == null ? null : Number(body.versionId);
    const versionNo = body?.versionNo == null ? null : Number(body.versionNo);
    if ((versionId == null || !Number.isFinite(versionId)) && (versionNo == null || !Number.isFinite(versionNo))) {
      return c.json(fail(1001, '缺少回滚目标：请传 versionId 或 versionNo'));
    }

    const user = c.get('user');
    try {
      const result = await aiWorkflowAuthoringService.rollbackWorkflow(
        idOrKey,
        { versionId, versionNo },
        Number(user?.id ?? 0),
      );
      logger.info(
        `[ai-workflow] 回滚: key=${result.workflowKey}, v${result.fromVersionNo ?? '无'} → v${result.currentVersionNo}, ` +
        `版本总数=${result.versionCount}, enabled=${result.enabled}, by=${user?.id}`,
      );
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('回滚 AI 工作流失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  // ------------------------------------------------------------- 审计（U3 后端留痕）

  /**
   * GET /api/v1/ai-workflows/audit-logs —— 审计分页列表
   * 过滤：workflowKey（等价 targetType=WORKFLOW）/ targetType / action / operatorId / startTime / endTime
   */
  async listAuditLogs(c: Context) {
    try {
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const rawPageSize = parseInt(c.req.query('pageSize') || '20', 10) || 20;
      const pageSize = Math.min(Math.max(1, rawPageSize), MAX_PAGE_SIZE);
      const operatorIdRaw = c.req.query('operatorId');
      const operatorId = operatorIdRaw ? Number(operatorIdRaw) : undefined;
      if (operatorIdRaw && !Number.isFinite(operatorId)) return c.json(fail(1001, 'operatorId 必须是数字'));

      const result = await aiWorkflowAuditService.list({
        page,
        pageSize,
        workflowKey: c.req.query('workflowKey') || undefined,
        targetType: c.req.query('targetType') || undefined,
        action: c.req.query('action') || undefined,
        operatorId,
        startTime: c.req.query('startTime') || undefined,
        endTime: c.req.query('endTime') || undefined,
      });
      return c.json(paginated(result.items, result.total, result.page, result.pageSize));
    } catch (error: any) {
      logger.error('查询 AI 工作流审计失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-workflows/audit-logs/:id —— 单条审计详情 */
  async getAuditLog(c: Context) {
    const id = Number(c.req.param('id'));
    if (!Number.isFinite(id) || id <= 0) return c.json(fail(1001, '审计 id 不合法'));
    try {
      const row = await aiWorkflowAuditService.getById(id);
      if (!row) return c.json(fail(1005, '审计记录不存在'));
      return c.json(success(row));
    } catch (error: any) {
      logger.error('查询 AI 工作流审计详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-workflows/workflows/:idOrKey/audit-logs —— 按工作流查审计（业务键口径） */
  async getWorkflowAuditLogs(c: Context) {
    const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
    if (!idOrKey) return c.json(fail(1001, '工作流标识不能为空'));
    try {
      const workflow = await aiWorkflowAuthoringService.resolveWorkflow(idOrKey);
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const rawPageSize = parseInt(c.req.query('pageSize') || '20', 10) || 20;
      const pageSize = Math.min(Math.max(1, rawPageSize), MAX_PAGE_SIZE);
      const result = await aiWorkflowAuditService.list({
        page,
        pageSize,
        workflowKey: workflow.workflowKey,
        action: c.req.query('action') || undefined,
        operatorId: c.req.query('operatorId') ? Number(c.req.query('operatorId')) : undefined,
        startTime: c.req.query('startTime') || undefined,
        endTime: c.req.query('endTime') || undefined,
      });
      return c.json(paginated(result.items, result.total, result.page, result.pageSize));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('按工作流查询审计失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
