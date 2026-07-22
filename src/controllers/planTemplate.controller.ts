import { Context } from 'hono';
import { planTemplateService } from '../services/planTemplate.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 计划模板控制器
 */
export const planTemplateController = {
  /**
   * GET /api/planTemplates
   * 获取模板列表
   */
  async getTemplates(c: Context) {
    try {
      const result = await planTemplateService.getTemplates();
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询计划模板失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/planTemplates
   * 创建模板
   */
  async createTemplate(c: Context) {
    try {
      const body = await c.req.json();
      const { type, name, action, priority, color, content, note, sort } = body;

      if (!type) return c.json(fail(1001, 'type 不能为空'));
      if (!name) return c.json(fail(1001, 'name 不能为空'));
      if (!action) return c.json(fail(1001, 'action 不能为空'));

      const result = await planTemplateService.createTemplate({ type, name, action, priority, color, content, note, sort });
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建计划模板失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /**
   * PUT /api/planTemplates/:id
   * 更新模板
   */
  async updateTemplate(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await planTemplateService.getTemplateById(id);
      if (!existing) {
        return c.json(fail(1005, '计划模板不存在'));
      }

      const result = await planTemplateService.updateTemplate(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新计划模板失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/planTemplates/:id
   * 删除模板
   */
  async deleteTemplate(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const result = await planTemplateService.deleteTemplate(id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除计划模板失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};