import { Context } from 'hono';
import { aiSkillsService } from '../modules/data-analysis/providers/aiSkills.provider.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * AI 技能控制器
 */
export const aiSkillsController = {
  /** GET /api/v1/ai-skills */
  async getList(c: Context) {
    try {
      const category = c.req.query('category');
      const keyword = c.req.query('keyword');
      const list = await aiSkillsService.getList({ category, keyword });
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询 AI 技能列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-skills */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      if (!body.skillKey) return c.json(fail(1001, 'skillKey 不能为空'));
      if (!body.skillName) return c.json(fail(1001, 'skillName 不能为空'));
      const result = await aiSkillsService.create(body);
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建 AI 技能失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** PUT /api/v1/ai-skills/:id */
  async update(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const result = await aiSkillsService.update(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新 AI 技能失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/ai-skills/:id/toggle */
  async toggle(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const newEnabled = await aiSkillsService.toggleEnabled(id);
      if (newEnabled === null) return c.json(fail(1005, '技能不存在'));
      return c.json(success({ enabled: newEnabled }));
    } catch (error: any) {
      logger.error('切换技能状态失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/ai-skills/:id */
  async delete(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      await aiSkillsService.delete(id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除 AI 技能失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-skills/:id/versions */
  async getVersions(c: Context) {
    try {
      const skillId = parseInt(c.req.param('id'));
      const list = await aiSkillsService.getVersions(skillId);
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询技能版本列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-skills/:id/rollback */
  async rollback(c: Context) {
    try {
      const skillId = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const version = parseInt(body.version);
      if (!version || version < 1) return c.json(fail(1001, 'version 不能为空且必须 >= 1'));
      const result = await aiSkillsService.rollback(skillId, version);
      return c.json(success(result, '回滚成功'));
    } catch (error: any) {
      logger.error('回滚技能版本失败:', error.message);
      return c.json(fail(5000, error.message || '服务器内部错误'));
    }
  },
};
