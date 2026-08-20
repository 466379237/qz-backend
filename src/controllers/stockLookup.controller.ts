import { Context } from 'hono';
import { stockLookupService } from '../services/stockLookup.service.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 股票代码/名称互查控制器
 * 输入股票代码或名称其一，返回候选列表，用于新增股票时自动补全另一项
 */
export const stockLookupController = {
  /** 股票代码/名称互查 */
  async lookup(c: Context) {
    try {
      const keyword = String(c.req.query('keyword') || '').trim();
      if (!keyword) return c.json(fail(1001, '请输入股票代码或名称'));

      const matches = await stockLookupService.search(keyword);
      return c.json(success({ keyword, matches }));
    } catch (error: any) {
      logger.error('股票查询失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** 股票权威解析（妙想优先）：新增股票点确定后回填正确代码/名称 */
  async resolve(c: Context) {
    try {
      const keyword = String(c.req.query('keyword') || '').trim();
      if (!keyword) return c.json(fail(1001, '请输入股票代码或名称'));

      const matches = await stockLookupService.resolve(keyword);
      return c.json(success({ keyword, matches }));
    } catch (error: any) {
      logger.error('股票解析失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
