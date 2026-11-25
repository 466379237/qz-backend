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
import { etfFundProvider } from './providers/etfFund.provider.js';
import { DATA_SOURCES, resolveSource } from './sources.js';

/**
 * 懒加载编排器
 *
 * 为什么不用静态 import：orchestrator → engine → tool.handler → data-analysis providers
 * → 本文件 形成模块环。静态引用时 `dataFetchOrchestrator` 可能在本模块求值阶段尚未初始化；
 * 改成动态 import（模块缓存只加载一次）可彻底避开启动期 TDZ，同时保留原生 ESM 语义。
 */
type OrchestratorModule = typeof import('../../services/dataFetchOrchestrator.service.js');
let orchestratorPromise: Promise<OrchestratorModule> | null = null;
function loadOrchestrator(): Promise<OrchestratorModule> {
  orchestratorPromise ??= import('../../services/dataFetchOrchestrator.service.js');
  return orchestratorPromise;
}

export const dataFetch = {
  /**
   * 实时行情
   * 门面委托 orchestrator：开关关闭时行为与原来完全一致（走 provider legacy 链），
   * 打开后按数据获取工作流编排源顺序。
   */
  quote: {
    get: async (query: Parameters<typeof quoteProvider.get>[0]) => (await loadOrchestrator()).dataFetchOrchestrator.getQuote(query),
    getBatch: async (codes: string[]) => (await loadOrchestrator()).dataFetchOrchestrator.getQuoteBatch(codes),
  },
  /** 日K线 / 收盘价（同上） */
  kline: {
    getDaily: async (query: Parameters<typeof klineProvider.getDaily>[0]) => (await loadOrchestrator()).dataFetchOrchestrator.getDailyKline(query),
    getClose: async (code: string, tradeDate: string) => (await loadOrchestrator()).dataFetchOrchestrator.getClosePrice(code, tradeDate),
  },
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
  boardKline: {
    ...boardKlineProvider,
    /** 板块日K：开关打开后走 market_sector_v1，否则回落 provider legacy 链 */
    getEastmoneyBoardKline: async (boardCode: string) =>
      (await loadOrchestrator()).dataFetchOrchestrator.getBoardKline(boardCode),
  },
  /** 基金（ETF）基本信息 / 全部披露持仓 / 前十大兜底 */
  etfFund: etfFundProvider,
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
  MarketPhase,
  MarketFreshness,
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
export type { BoardKlineBar, MxBoardClose } from './providers/boardKline.provider.js';
export type { EtfFundBasicInfo, EtfHoldingItem, EtfHoldingsResult } from './providers/etfFund.provider.js';

export { classifySecurity, getMarketPrefix, isLikelyGarbledName } from './utils.js';