import { Context } from 'hono';
import { dataFetch } from '../modules/data-fetch/index.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 股票K线控制器 — 腾讯行情日K数据（前复权）
 */
export const stockKlineController = {
  /**
   * GET /api/v1/holdings/kline/:stockCode
   * 获取单只股票的历史K线（日K OHLC，供蜡烛图展示）
   */
  async getKline(c: Context) {
    try {
      const stockCode = c.req.param('stockCode');
      if (!stockCode) {
        return c.json(fail(4001, '股票代码不能为空'));
      }
      const limit = Number(c.req.query('limit')) || 120;
      // 统一经 data-fetch 门面获取日K
      const result = await dataFetch.kline.getDaily({ code: stockCode, limit });
      if (!result.success || !result.data) {
        throw new Error(result.message || '获取K线失败');
      }
      return c.json(success({ stockCode, klines: result.data, source: result.source }));
    } catch (error: any) {
      logger.error('获取K线失败:', error.message);
      return c.json(fail(5000, error.message || '获取K线失败'));
    }
  },
};
