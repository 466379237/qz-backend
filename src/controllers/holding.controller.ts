import { Context } from 'hono';
import { holdingService } from '../services/holding.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 持仓查询控制器
 */
export const holdingController = {
  /**
   * GET /api/holdings
   * 查询当前持仓（实时计算）
   */
  async getHoldings(c: Context) {
    try {
      const holdings = await holdingService.calculateHoldings();
      return c.json(success(holdings));
    } catch (error: any) {
      logger.error('查询持仓失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * GET /api/holdings/:stockCode
   * 查询单只股票持仓
   */
  async getHoldingByStock(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      const holding = await holdingService.getHoldingByStock(stockCode);
      if (!holding) {
        return c.json(fail(1005, '该股票无持仓记录'));
      }
      return c.json(success(holding));
    } catch (error: any) {
      logger.error('查询单只股票持仓失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
