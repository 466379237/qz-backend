import { Context } from 'hono';
import { signalService } from '../services/signal.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 信号记录控制器
 */
export const signalController = {
  /**
   * GET /api/signals
   * 查询信号列表（分页+筛选）
   */
  async getSignals(c: Context) {
    try {
      const query = c.req.query();
      const result = await signalService.getSignals({
        page: query.page ? parseInt(query.page) : 1,
        pageSize: query.pageSize ? parseInt(query.pageSize) : 20,
        sourceName: query.sourceName,
        signalType: query.signalType,
        stockCode: query.stockCode,
        startDate: query.startDate,
        endDate: query.endDate,
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
      });
      return c.json(success(result));
    } catch (error: any) {
      logger.error('查询信号列表失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * PUT /api/signals/:id/trigger
   * 触发信号（标记已执行）
   */
  async triggerSignal(c: Context) {
    try {
      const id = parseInt(c.req.param('id'));
      const body = await c.req.json().catch(() => ({}));
      const tradeId = body.tradeId;

      const signal = await signalService.getSignalById(id);
      if (!signal) {
        return c.json(fail(1005, '信号记录不存在'));
      }

      await signalService.linkToTrade(id, tradeId);
      return c.json(success({ id, tradeId }, '信号已触发'));
    } catch (error: any) {
      logger.error('触发信号失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
