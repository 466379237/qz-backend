import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { watchlistService, toWatchlistCategory } from '../services/watchlist.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 关注列表控制器
 */
export const watchlistController = {
  async getList(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      // 白名单收窄：合法分类才进 SQL；兼容旧 status 参数（旧 PAST_HOLDING 归入关注中）
      const category = toWatchlistCategory(c.req.query('category') ?? c.req.query('status'));
      const stockCode = c.req.query('stockCode');
      // 关注股票页按需回填实时行情（与做T列表同源）；其他页面不传，保持原行为
      const withQuote = c.req.query('withQuote') === '1';
      const result = await watchlistService.getList(
        userId,
        category ? { category } : undefined,
        stockCode,
        withQuote,
      );
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询关注列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async create(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      if (!body.stockCode || !body.stockName) {
        return c.json(fail(1001, 'stockCode 和 stockName 不能为空'));
      }

      const result = await watchlistService.create(body, userId);
      return c.json(success(result, '添加关注成功'));
    } catch (error: any) {
      logger.error('添加关注失败:', error.stack || error.message);
      const msg = error?.message || '服务器内部错误';
      if (/已在关注列表/.test(msg)) {
        return c.json(fail(4001, msg));
      }
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async update(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      await watchlistService.update(userId, id, body);
      return c.json(success(null, '更新关注成功'));
    } catch (error: any) {
      logger.error('更新关注失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async remove(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      await watchlistService.remove(userId, id);
      return c.json(success(null, '删除关注成功'));
    } catch (error: any) {
      logger.error('删除关注失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async promoteToHolding(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      if (!id) return c.json(fail(1001, 'id 参数无效'));

      const body = await c.req.json();
      await watchlistService.promoteToHolding(userId, id, body);
      return c.json(success(null, '转持有成功'));
    } catch (error: any) {
      logger.error('关注转持有失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
