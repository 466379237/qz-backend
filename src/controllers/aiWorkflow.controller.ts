import { Context } from 'hono';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import {
  getWorkflowConfigs,
  updateWorkflowConfig,
  WorkflowConfigError,
} from '../modules/ai-workflow/rollout.service.js';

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
};
