import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { tradeService } from '../services/trade.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 交易记录控制器
 */
export const tradeController = {
  async getTrades(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const query = c.req.query();
      const result = await tradeService.getTrades(userId, {
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 20,
        stockCode: query.stockCode,
        direction: query.direction,
        startDate: query.startDate,
        endDate: query.endDate,
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询交易记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async createTrade(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const body = await c.req.json();
      const { stockCode, stockName, direction, quantity, price, tradeDate, note, sourceSmsId, strategyId } = body;

      if (!stockCode) return c.json(fail(1001, 'stockCode 不能为空'));
      if (!stockName) return c.json(fail(1001, 'stockName 不能为空'));
      if (!direction || !['BUY', 'SELL'].includes(direction)) return c.json(fail(1001, 'direction 必须为 BUY 或 SELL'));
      if (!quantity || quantity <= 0) return c.json(fail(1001, 'quantity 必须为正整数'));
      if (!price || price <= 0) return c.json(fail(1001, 'price 必须为正数'));
      if (!tradeDate) return c.json(fail(1001, 'tradeDate 不能为空'));

      const result = await tradeService.createTrade(userId, {
        stockCode,
        stockName,
        direction,
        quantity,
        price,
        tradeDate,
        note,
        sourceSmsId,
        strategyId: strategyId != null ? parseInt(strategyId) : undefined,
        source: 'manual',
      });

      return c.json(success(result, '创建成功'));
    } catch (error: any) {
      logger.error('创建交易记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async updateTrade(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json();

      const existing = await tradeService.getTradeById(userId, id);
      if (!existing) {
        return c.json(fail(1005, '交易记录不存在'));
      }

      const result = await tradeService.updateTrade(userId, id, body);
      return c.json(success(result, '更新成功'));
    } catch (error: any) {
      logger.error('更新交易记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  async deleteTrade(c: Context) {
    try {
      const userId = getCurrentUserId(c);
      const id = parseInt(c.req.param('id'));
      const result = await tradeService.deleteTrade(userId, id);
      return c.json(success(result, '删除成功'));
    } catch (error: any) {
      logger.error('删除交易记录失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
