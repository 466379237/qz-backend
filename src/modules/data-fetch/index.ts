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
import { DATA_SOURCES, resolveSource } from './sources.js';

export const dataFetch = {
  quote: quoteProvider,
  kline: klineProvider,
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

export { classifySecurity, getMarketPrefix, isLikelyGarbledName } from './utils.js';