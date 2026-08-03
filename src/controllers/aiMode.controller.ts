import { Context } from 'hono';
import { aiModeService } from '../services/aiMode.service.js';
import { success, fail, paginated } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * AI 模式控制器（大模型 + Skills 调试台）
 */
export const aiModeController = {
  /** GET /api/v1/ai-modes */
  async getList(c: Context) {
    try {
      const keyword = c.req.query('keyword');
      const list = await aiModeService.getList({ keyword });
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询 AI 模式列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-modes */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      if (!body.modeName) return c.json(fail(1001, '模式名称不能为空'));
      const result = await aiModeService.create(body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建 AI 模式失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** PUT /api/v1/ai-modes/:id */
  async update(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const result = await aiModeService.update(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新 AI 模式失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/ai-modes/:id/toggle */
  async toggle(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const newEnabled = await aiModeService.toggleEnabled(id);
      if (newEnabled === null) return c.json(fail(1005, '模式不存在'));
      return c.json(success({ enabled: newEnabled }));
    } catch (error: any) {
      logger.error('切换模式状态失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/ai-modes/:id */
  async delete(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      await aiModeService.delete(id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除 AI 模式失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-modes/:id/run — 调试运行（LLM 调用 + 解析 + 落库） */
  async run(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      if (!body.modelId) return c.json(fail(1001, '请选择大模型'));
      if (!body.input || !String(body.input).trim()) return c.json(fail(1001, '请输入测试内容'));
      const result = await aiModeService.run(id, {
        modelId: Number(body.modelId),
        input: String(body.input),
        skillIds: Array.isArray(body.skillIds) ? body.skillIds.map(Number) : undefined,
        systemPrompt: body.systemPrompt,
      });
      return c.json(success(result, '调试运行完成'));
    } catch (error: any) {
      logger.error('AI 模式调试运行失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-modes/:id/runs — 历史运行记录（分页） */
  async getRuns(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const page = parseInt(c.req.query('page') || '1', 10);
      const pageSize = parseInt(c.req.query('pageSize') || '10', 10);
      const { list, total } = await aiModeService.getRuns(id, page, pageSize);
      return c.json(paginated(list, total, page, pageSize));
    } catch (error: any) {
      logger.error('查询运行记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
