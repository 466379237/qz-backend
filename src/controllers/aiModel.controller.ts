import { Context } from 'hono';
import { aiModelService } from '../modules/data-analysis/providers/aiModel.provider.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * AI 大模型配置控制器
 */
export const aiModelController = {
  /** GET /api/v1/ai-models */
  async getList(c: Context) {
    try {
      const list = await aiModelService.getList();
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询 AI 模型列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-models */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      if (!body.modelName) return c.json(fail(1001, '模型名称不能为空'));
      if (!body.apiUrl) return c.json(fail(1001, 'API 地址不能为空'));
      if (!body.model) return c.json(fail(1001, '模型名不能为空'));
      if (!body.apiKey) return c.json(fail(1001, 'API Key 不能为空'));
      const result = await aiModelService.create(body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建 AI 模型失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** PUT /api/v1/ai-models/:id */
  async update(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const result = await aiModelService.update(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新 AI 模型失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/ai-models/:id/toggle */
  async toggle(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const newEnabled = await aiModelService.toggleEnabled(id);
      if (newEnabled === null) return c.json(fail(1005, '模型不存在'));
      return c.json(success({ enabled: newEnabled }));
    } catch (error: any) {
      logger.error('切换模型状态失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/ai-models/:id/default */
  async setDefault(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      await aiModelService.setDefault(id);
      return c.json(success(null, '已设为默认模型'));
    } catch (error: any) {
      logger.error('设置默认模型失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-models/:id/test */
  async test(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const result = await aiModelService.testModel(id);
      return c.json(success(result, '连接正常'));
    } catch (error: any) {
      logger.error('测试 AI 模型失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/ai-models/:id */
  async delete(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      await aiModelService.delete(id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除 AI 模型失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },
};
