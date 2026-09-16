import { Context } from 'hono';
import { dataFetch } from '../modules/data-fetch/index.js';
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

      // 统一经 data-fetch 门面互查（本地库 → 新浪 suggest）
      const result = await dataFetch.lookup.search(keyword);
      if (!result.success || !result.data) {
        throw new Error(result.message || '股票查询失败');
      }
      return c.json(success({ keyword, matches: result.data, source: result.source }));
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

      // 统一经 data-fetch 门面权威解析（妙想优先）
      const result = await dataFetch.lookup.resolve(keyword);
      if (!result.success || !result.data) {
        throw new Error(result.message || '股票解析失败');
      }
      return c.json(success({ keyword, matches: result.data, source: result.source }));
    } catch (error: any) {
      logger.error('股票解析失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
