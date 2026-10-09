import { Context } from 'hono';
import { dataFetch } from '../modules/data-fetch/index.js';
import { success, fail } from '../utils/response.js';
import { logger } from '../utils/logger.js';

/**
 * 股票近3天公告 / 重要资讯 控制器
 */
export const stockNewsController = {
  /**
   * 查询股票近 N 天公告和重要资讯
   * GET /api/v1/stocks/:stockCode/recent-news?days=3
   * 默认近 3 天，可通过 days 参数调整（1~7）
   */
  async getRecentNews(c: Context) {
    try {
      const stockCode = String(c.req.param('stockCode') || '').trim();
      if (!/^\d{6}$/.test(stockCode)) {
        return c.json(fail(1001, 'stockCode 必须为 6 位数字'));
      }
      const daysRaw = parseInt(String(c.req.query('days') || '3'), 10);
      const days = Number.isFinite(daysRaw) ? Math.min(7, Math.max(1, daysRaw)) : 3;

      // 统一经 data-fetch 门面查询近 N 天公告（妙想权威）
      const result = await dataFetch.news.fetchRecentNews(stockCode, days);
      if (!result.success || !result.data) {
        throw new Error(result.message || '公告查询失败');
      }
      return c.json(success(result.data));
    } catch (error: any) {
      logger.error(`查询股票近3天公告失败: ${error?.message || error}`);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /**
   * 一键拉黑资讯数据源
   * POST /api/v1/stocks/news-source/blacklist
   * body: { sourceUrl: string, sourceName?: string }
   * 把 sourceUrl 的域名写入 news_source_blacklist 数据字典并失效名单缓存
   */
  async blacklistSource(c: Context) {
    try {
      const body = await c.req.json().catch(() => ({}));
      const sourceUrl = String(body?.sourceUrl ?? '').trim();
      const sourceName = String(body?.sourceName ?? '').trim() || null;
      if (!sourceUrl) {
        return c.json(fail(1001, 'sourceUrl 不能为空'));
      }

      const result = await dataFetch.news.blacklistSource(sourceUrl, sourceName);
      if (!result.success || !result.data) {
        return c.json(fail(2001, result.message || '拉黑数据源失败'));
      }
      return c.json(success(result.data));
    } catch (error: any) {
      logger.error(`拉黑资讯数据源失败: ${error?.message || error}`);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },
};
