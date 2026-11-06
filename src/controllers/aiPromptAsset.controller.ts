import { Context } from 'hono';
import { success, fail, paginated } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { WorkflowError } from '../modules/ai-workflow/types.js';
import { aiPromptAssetService } from '../services/aiPromptAsset.service.js';

/**
 * 提示词资产库控制器（C-F prompt）
 *
 * 读：登录可见；写：仅 SUPER_ADMIN（路由层拦截）。
 * 写接口不登记进 ai_tools —— 注册制仍保持全只读。
 */
function failFromWorkflowError(error: unknown) {
  if (error instanceof WorkflowError) {
    return fail(error.code, `[${error.errorCode}] ${error.message}`);
  }
  return null;
}

async function readJson(c: Context): Promise<any> {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

export const aiPromptAssetController = {
  /** GET /api/v1/ai-prompts —— 资产列表（按 key/名称搜索、按状态过滤） */
  async list(c: Context) {
    try {
      const result = await aiPromptAssetService.listAssets({
        page: parseInt(c.req.query('page') || '1', 10) || 1,
        pageSize: parseInt(c.req.query('pageSize') || '20', 10) || 20,
        keyword: c.req.query('keyword') || undefined,
        status: c.req.query('status') || undefined,
      });
      return c.json(paginated(result.items, result.total, result.page, result.pageSize));
    } catch (error: any) {
      logger.error('查询提示词资产列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-prompts/:idOrKey?versionId= —— 详情 + 版本清单 + 指定版本正文 */
  async detail(c: Context) {
    const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
    if (!idOrKey) return c.json(fail(1001, '资产标识不能为空'));
    const versionIdRaw = c.req.query('versionId');
    const versionId = versionIdRaw ? Number(versionIdRaw) : undefined;
    if (versionIdRaw && !Number.isFinite(versionId)) return c.json(fail(1001, 'versionId 必须是数字'));
    try {
      const detail = await aiPromptAssetService.getAsset(idOrKey, versionId);
      if (!detail) return c.json(fail(1005, '提示词资产不存在'));
      return c.json(success(detail));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('查询提示词资产详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-prompts —— 新建资产（同时落 v1） */
  async create(c: Context) {
    const body = await readJson(c);
    if (!body || typeof body !== 'object') return c.json(fail(1001, '请求体必须是 JSON'));
    const user = c.get('user');
    try {
      const result = await aiPromptAssetService.createAsset({
        assetKey: body.assetKey,
        assetName: body.assetName,
        description: body.description,
        content: body.content,
        variables: Array.isArray(body.variables) ? body.variables : undefined,
        status: body.status,
      }, Number(user?.id ?? 0));
      logger.info(`[prompt-asset] 新建 key=${result.assetKey} v1=${result.currentVersionId} by=${user?.id}`);
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('新建提示词资产失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-prompts/:idOrKey/versions —— 新增版本（旧版本永不覆盖） */
  async createVersion(c: Context) {
    const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
    if (!idOrKey) return c.json(fail(1001, '资产标识不能为空'));
    const body = await readJson(c);
    if (!body || typeof body !== 'object') return c.json(fail(1001, '请求体必须是 JSON'));
    const user = c.get('user');
    try {
      const result = await aiPromptAssetService.createVersion(idOrKey, {
        content: body.content,
        variables: Array.isArray(body.variables) ? body.variables : undefined,
        remark: body.remark ?? null,
        activate: body.activate !== false,
      }, Number(user?.id ?? 0));
      logger.info(`[prompt-asset] 新版本 key=${result.assetKey} v${result.currentVersionNo} by=${user?.id}`);
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('新增提示词版本失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-prompts/:idOrKey/status —— 启停（ACTIVE / DISABLED） */
  async setStatus(c: Context) {
    const idOrKey = String(c.req.param('idOrKey') ?? '').trim();
    if (!idOrKey) return c.json(fail(1001, '资产标识不能为空'));
    const body = await readJson(c);
    if (!body || typeof body !== 'object') return c.json(fail(1001, '请求体必须是 JSON'));
    const user = c.get('user');
    try {
      const result = await aiPromptAssetService.setStatus(idOrKey, body.status, Number(user?.id ?? 0));
      return c.json(success(result));
    } catch (error: any) {
      const mapped = failFromWorkflowError(error);
      if (mapped) return c.json(mapped);
      logger.error('更新提示词资产状态失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
