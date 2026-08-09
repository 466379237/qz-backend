import { Context } from 'hono';
import { sysConfigService } from '../services/sysConfig.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 系统配置控制器
 */
export const sysConfigController = {
  /** GET /api/v1/sys-configs */
  async getList(c: Context) {
    try {
      const group = c.req.query('group');
      const list = await sysConfigService.getList(group);
      return c.json(success(list));
    } catch (error: any) {
      logger.error('查询系统配置失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/sys-configs */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      if (!body.configKey) return c.json(fail(1001, 'configKey 不能为空'));
      if (!body.configValue) return c.json(fail(1001, 'configValue 不能为空'));
      if (!body.configName) return c.json(fail(1001, 'configName 不能为空'));
      await sysConfigService.create(body);
      return c.json(success(null, '创建成功'));
    } catch (error: any) {
      logger.error('创建系统配置失败:', error.message);
      // 业务校验错误（如复盘AI模式未启用）直接返回给前端
      if (error.message && !error.message.includes('服务器')) {
        return c.json(fail(1001, error.message));
      }
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PUT /api/v1/sys-configs/:id */
  async update(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      await sysConfigService.update(id, body);
      return c.json(success(null, '更新成功'));
    } catch (error: any) {
      logger.error('更新系统配置失败:', error.message);
      if (error.message && !error.message.includes('服务器')) {
        return c.json(fail(1001, error.message));
      }
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** PATCH /api/v1/sys-configs/:id/toggle */
  async toggle(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const newEnabled = await sysConfigService.toggleEnabled(id);
      if (newEnabled === null) return c.json(fail(1005, '配置不存在'));
      return c.json(success({ enabled: newEnabled }));
    } catch (error: any) {
      logger.error('切换配置状态失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/sys-configs/key/:key — 按 key 查询单个配置 */
  async getByKey(c: Context) {
    try {
      const key = c.req.param('key');
      if (!key) return c.json(fail(1001, 'configKey 不能为空'));
      const config = await sysConfigService.getByKey(key);
      if (!config) return c.json(fail(1005, '配置不存在'));
      return c.json(success(config));
    } catch (error: any) {
      logger.error('按 key 查询配置失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** DELETE /api/v1/sys-configs/:id */
  async delete(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      await sysConfigService.delete(id);
      return c.json(success(null, '删除成功'));
    } catch (error: any) {
      logger.error('删除系统配置失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
