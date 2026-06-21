import { Context } from 'hono';
import { configService } from '../services/config.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 信号来源配置控制器
 */
export const configController = {
  /**
   * GET /api/signalSources
   * 查询信号来源列表
   */
  async getSources(c: Context) {
    try {
      const sources = await configService.getSources();
      return c.json(success(sources));
    } catch (error: any) {
      logger.error('查询信号来源失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/signalSources
   * 新增信号来源
   */
  async createSource(c: Context) {
    try {
      const body = await c.req.json();
      const { sourceName, sourcePhone, keywordPattern, enabled } = body;

      if (!sourceName) return c.json(fail(1001, 'sourceName 不能为空'));
      if (!sourcePhone) return c.json(fail(1001, 'sourcePhone 不能为空'));

      const result = await configService.createSource({
        sourceName,
        sourcePhone,
        keywordPattern: keywordPattern || '',
        enabled: enabled !== undefined ? enabled : true,
      });
      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建信号来源失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/signalSources/:id
   * 更新信号来源
   */
  async updateSource(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await configService.getSourceById(id);
      if (!existing) {
        return c.json(fail(1005, '信号来源不存在'));
      }

      const result = await configService.updateSource(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新信号来源失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/signalSources/:id
   * 删除信号来源
   */
  async deleteSource(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const result = await configService.deleteSource(id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除信号来源失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
