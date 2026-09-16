import { Context } from 'hono';
import { getCurrentUserId } from '../utils/auth.js';
import { mxSelfSelectService } from '../modules/data-fetch/providers/mxSelfSelect.provider.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 东方财富自选管理控制器（公共接口）
 */
export const mxSelfSelectController = {
  /**
   * 批量添加股票到东方财富自选
   * 入参：{ stocks: [{ code, name? }] }，code 必须为 6 位数字代码
   */
  async add(c: Context) {
    try {
      getCurrentUserId(c);
      const body = await c.req.json();
      const stocks = Array.isArray(body?.stocks) ? body.stocks : null;

      if (!stocks || stocks.length === 0) {
        return c.json(fail(1001, 'stocks 不能为空'));
      }
      for (const item of stocks) {
        const code = String(item?.code || '').trim();
        if (!/^\d{6}$/.test(code)) {
          return c.json(fail(1001, `股票代码格式无效：${code || '(空)'}`));
        }
      }

      const result = await mxSelfSelectService.addStocks(stocks);
      return c.json(success(result, '批量添加自选完成'));
    } catch (error: any) {
      const msg = error?.message || '服务器内部错误';
      logger.error('批量添加自选失败:', error?.stack || error?.message || error);
      if (/MX_APIKEY 未配置/.test(msg)) {
        return c.json(fail(5000, '服务器未配置 MX_APIKEY，无法调用东方财富自选接口'));
      }
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
