import { Context } from 'hono';
import { aiModeService } from '../modules/data-analysis/providers/aiMode.provider.js';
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
      const pageRaw = c.req.query('page');
      // 带 page 参数时走服务端分页；否则维持全量数组返回（兼容详情页 find 与设置页下拉）
      if (pageRaw) {
        const page = parseInt(pageRaw, 10) || 1;
        const pageSize = parseInt(c.req.query('pageSize') || '10', 10) || 10;
        const { list, total } = await aiModeService.getList({ keyword, page, pageSize });
        return c.json(paginated(list, total, page, pageSize));
      }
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

  /**
   * POST /api/v1/ai-modes/:id/run — 调试运行（异步）
   * 立刻返回 runId，LLM 调用后台执行；前端轮询 /runs/:runId 获取结果，可调用 /runs/:runId/cancel 中断
   */
  async run(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      if (!body.modelId) return c.json(fail(1001, '请选择大模型'));
      if (!body.input || !String(body.input).trim()) return c.json(fail(1001, '请输入测试内容'));
      const result = await aiModeService.startRun(id, {
        modelId: Number(body.modelId),
        input: String(body.input),
        skillIds: Array.isArray(body.skillIds) ? body.skillIds.map(Number) : undefined,
        systemPrompt: body.systemPrompt,
      });
      return c.json(success(result, '调试运行已启动'));
    } catch (error: any) {
      logger.error('AI 模式调试运行启动失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-modes/runs/:runId — 单条运行记录（异步轮询用） */
  async getRunById(c: Context) {
    try {
      const runId = parseInt(c.req.param('runId'));
      const run = await aiModeService.getRunById(runId);
      if (!run) return c.json(fail(1005, '运行记录不存在'));
      return c.json(success(run));
    } catch (error: any) {
      logger.error('查询运行记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-modes/runs/:runId/cancel — 取消运行中的调试任务 */
  async cancelRun(c: Context) {
    try {
      const runId = parseInt(c.req.param('runId'));
      const ok = await aiModeService.cancelRun(runId);
      if (!ok) return c.json(fail(1005, '任务不存在或已结束'));
      return c.json(success(null, '已请求取消'));
    } catch (error: any) {
      logger.error('取消调试运行失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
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

  /** GET /api/v1/ai-modes/:id/usage-stats?days=30 — 用量/成本统计（按模型分组） */
  async getUsageStats(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const days = parseInt(c.req.query('days') || '30', 10);
      const stats = await aiModeService.getUsageStats(id, days);
      return c.json(success(stats));
    } catch (error: any) {
      logger.error('查询用量统计失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
