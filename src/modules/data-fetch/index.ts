/**
 * 数据获取模块 — 门面入口
 *
 * 业务方统一从这里获取外部行情/资讯数据：
 *   dataFetch.quote.get/getBatch   — 实时行情
 *   dataFetch.kline.getDaily/getClose — 日K线 / 权威收盘价
 *   dataFetch.sources               — 数据源等级注册表
 *
 * 所有方法统一返回 FetchResult<T>，成功/失败以 success 字段区分（失败不抛异常）。
 */

import { quoteProvider } from './providers/quote.provider.js';
import { klineProvider } from './providers/kline.provider.js';
import { holderProvider } from './providers/holder.provider.js';
import { marginProvider } from './providers/margin.provider.js';
import { newsProvider } from './providers/news.provider.js';
import { lookupProvider } from './providers/lookup.provider.js';
import { selfSelectProvider } from './providers/selfSelect.provider.js';
import { sectorProvider } from './providers/sector.provider.js';
import { boardKlineProvider } from './providers/boardKline.provider.js';
import { DATA_SOURCES, resolveSource } from './sources.js';

export const dataFetch = {
  quote: quoteProvider,
  kline: klineProvider,
  /** 股东户数/筹码概览 */
  holder: holderProvider,
  /** 融资融券 */
  margin: marginProvider,
  /** 公告/重要资讯 */
  news: newsProvider,
  /** 股票代码/名称互查 */
  lookup: lookupProvider,
  /** 东方财富自选管理 */
  selfSelect: selfSelectProvider,
  /** 个股所属板块 */
  sector: sectorProvider,
  /** 板块K线/成分股/妙想涨跌幅/合成K线（纯获取，评分由 data-analysis 负责） */
  boardKline: boardKlineProvider,
  /** 数据源等级注册表（只读元信息） */
  sources: {
    list: () => DATA_SOURCES,
    resolve: resolveSource,
  },
};

export type {
  SecurityType,
  SecurityRef,
  DataSourceLevel,
  FetchResult,
  QuoteQuery,
  QuoteData,
  KlineQuery,
  KlineBar,
  CloseQuote,
  SourceScope,
} from './types.js';
export type { DataSourceMeta } from './sources.js';
export type { LookupItem } from './providers/lookup.provider.js';
export type { SectorItem } from './providers/sector.provider.js';
export type {
  SelfSelectAddResult,
  SelfSelectStock,
  SelfSelectResultItem,
} from './providers/selfSelect.provider.js';
export type { StockHolderInfo, StockHolderTrend } from './providers/holder.provider.js';
export type { StockMarginInfo } from './providers/margin.provider.js';
export type {
  StockRecentNewsResult,
  StockRecentNewsItem,
} from './providers/news.provider.js';
export type { BoardKlineBar, MxBoardSeries } from './providers/boardKline.provider.js';

export { classifySecurity, getMarketPrefix, isLikelyGarbledName } from './utils.js';