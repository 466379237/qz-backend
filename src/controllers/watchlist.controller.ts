import { Context } from 'hono';
import { watchlistService } from '../services/watchlist.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 关注列表控制器
 */
export const watchlistController = {
  /**
   * GET /api/v1/watchlist
   * 查询关注列表
   */
  async getList(c: Context) {
    try {
      const status = c.req.query('status');
      const stockCode = c.req.query('stockCode');
      const result = await watchlistService.getList(status, stockCode);
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询关注列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/watchlist
   * 添加关注
   */
  async create(c: Context) {
    try {
      const body = await c.req.json();
      if (!body.stockCode || !body.stockName) {
        return c.json(fail(1001, 'stockCode 和 stockName 不能为空'));
      }
      // 从 JWT token 中获取 userId
      const user = c.get('user') as { id: number } | undefined
      const userId = user?.id
      if (!userId) return c.json(fail(1003, '未授权'))

      const result = await watchlistService.create(body, userId);
      return c.json(success(result, '添加关注成功'));
    } catch (error: any) {
      logger.error('添加关注失败:', error.stack || error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/v1/watchlist/:id
   * 编辑关注
   */
  async update(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      await watchlistService.update(id, body);
      return c.json(success(null, '更新关注成功'));
    } catch (error: any) {
      logger.error('更新关注失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/v1/watchlist/:id
   * 删除关注
   */
  async remove(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      await watchlistService.remove(id);
      return c.json(success(null, '删除关注成功'));
    } catch (error: any) {
      logger.error('删除关注失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/v1/watchlist/:id/promote
   * 关注转持有
   */
  async promoteToHolding(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      await watchlistService.promoteToHolding(id, body);
      return c.json(success(null, '转持有成功'));
    } catch (error: any) {
      logger.error('关注转持有失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
