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

/** 列表 pageSize 上限，避免前端一次拉全表 */
const MAX_PAGE_SIZE = 100;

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
};
