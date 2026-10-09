/**
 * 数据获取模块 — 股票公告/重要资讯适配器
 *
 * 委托 stockNewsService 查询近 N 天公告/重要资讯/研报，归一为统一 FetchResult<StockRecentNewsResult>。
 * 数据源：妙想 /news-search（需 MX_APIKEY，L1 权威）。
 */

import { stockNewsService } from './stockNews.provider.js';
import type { StockRecentNewsResult } from './stockNews.provider.js';
import type { DataSourceLevel, FetchResult } from '../types.js';

function ok<T>(data: T, source: string, level: DataSourceLevel): FetchResult<T> {
  return { success: true, data, source, sourceLevel: level, fetchedAt: new Date().toISOString() };
}

function fail<T = never>(message: string): FetchResult<T> {
  return { success: false, data: null, source: null, sourceLevel: null, fetchedAt: new Date().toISOString(), message };
}

export type {
  StockRecentNewsResult,
  StockRecentNewsItem,
} from './stockNews.provider.js';

export const newsProvider = {
  /**
   * 近 N 天公告/重要资讯（妙想权威，L1）
   * @param code 6 位证券代码
   * @param days 天数（1~7）
   * @param stockNameHint 股票名提示（缺省按代码查库）
   */
  async fetchRecentNews(code: string, days = 3, stockNameHint?: string | null): Promise<FetchResult<StockRecentNewsResult>> {
    try {
      const c = String(code ?? '').trim();
      if (!/^\d{6}$/.test(c)) return fail<StockRecentNewsResult>(`stockCode 必须为 6 位数字`);
      const d = Number.isFinite(Number(days)) ? Math.min(7, Math.max(1, Math.floor(Number(days)))) : 3;
      const result = await stockNewsService.fetchRecentNews(c, d, stockNameHint ?? null);
      const meta = { id: 'mx-data', level: 'L1' };
      return ok<StockRecentNewsResult>(result, meta.id, meta.level as DataSourceLevel);
    } catch (e: any) {
      return fail<StockRecentNewsResult>(e?.message || `公告查询失败`);
    }
  },

  /**
   * 一键拉黑数据源：把 sourceUrl 的域名写入 news_source_blacklist 字典并失效名单缓存
   * @param sourceUrl 资讯原文链接（由后端统一提取域名，保证与过滤规则一致）
   * @param sourceName 来源名称（可选，缺省用域名）
   */
  async blacklistSource(
    sourceUrl: string,
    sourceName?: string | null,
  ): Promise<FetchResult<{ domain: string; label: string; duplicated?: boolean; reEnabled?: boolean }>> {
    try {
      const result = await stockNewsService.blacklistSourceDomain(sourceUrl, sourceName ?? null);
      return ok(result, 'mx-data', 'L1');
    } catch (e: any) {
      return fail(e?.message || '拉黑数据源失败');
    }
  },
};