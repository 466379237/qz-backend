import { Context } from 'hono';
import { watchlistService } from '../services/watchlist.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 关注列表控制器
 */
export const watchlistController = {
  /**
   * GET /api/watchlist
   * 查询关注列表
   */
  async getWatchlist(c: Context) {
    try {
      const query = c.req.query();
      const result = await watchlistService.getWatchlist({
        status: query.status,
        stockCode: query.stockCode,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询关注列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/watchlist
   * 添加关注股票
   */
  async createWatchlistItem(c: Context) {
    try {
      const body = await c.req.json();
      const { stockCode, stockName, source, sourceChannel, sourceSignalId, note } = body;

      if (!stockCode) return c.json(fail(1001, 'stockCode 不能为空'));
      if (!stockName) return c.json(fail(1001, 'stockName 不能为空'));

      const result = await watchlistService.createWatchlistItem({
        stockCode,
        stockName,
        source,
        sourceChannel,
        sourceSignalId,
        note,
      });
      return c.json(success(result, '关注成功'));
    } catch (error: any) {
      logger.error('添加关注失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/watchlist/:id
   * 编辑关注
   */
  async updateWatchlistItem(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await watchlistService.getWatchlistItemById(id);
      if (!existing) {
        return c.json(fail(1005, '关注记录不存在'));
      }

      const result = await watchlistService.updateWatchlistItem(id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('编辑关注失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * DELETE /api/watchlist/:id
   * 删除关注
   */
  async deleteWatchlistItem(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const result = await watchlistService.deleteWatchlistItem(id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除关注失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * POST /api/watchlist/:id/promote
   * 关注转持有
   */
  async promoteToHolding(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();
      const { tradeType, quantity, price, tradeTime } = body;

      if (!tradeType) return c.json(fail(1001, 'tradeType 不能为空'));
      if (!quantity || quantity <= 0) return c.json(fail(1001, 'quantity 必须为正整数'));
      if (!price || price <= 0) return c.json(fail(1001, 'price 必须为正数'));

      const result = await watchlistService.promoteToHolding(id, { tradeType, quantity, price, tradeTime });
      return c.json(success(result, '关注转持有成功'));
    } catch (error: any) {
      if (error.message === '关注记录不存在') {
        return c.json(fail(1005, error.message));
      }
      if (error.message === '仅关注中的股票可转持有') {
        return c.json(fail(2001, error.message));
      }
      logger.error('关注转持有失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
