import { isLikelyGarbledName, type StockRealtimeQuote } from '../../../data-fetch/providers/stockPrice.provider.js';
import type { StockHolderInfo } from '../../../data-fetch/providers/stockHolder.provider.js';
import type { StockMarginInfo } from '../../../data-fetch/providers/stockMargin.provider.js';
import {
  strategyIndicatorService,
  type EnabledStrategyMeta,
  type StrategySignals,
} from '../strategyIndicator.provider.js';
import type { StrategySignalResult } from '../../../../constants/strategyContract.js';
// 仅类型引用（编译期擦除），避免与 provider 形成运行时循环依赖
import type { StockAiBundle, StockEvalParsed } from './stockEval.provider.js';

/**
 * 测评权威回写纯函数（拆解 T18）
 *
 * 设计口径：
 *   1) 只做「以服务端权威数据覆盖模型输出」，无 DB、无副作用（持久化仍留在 provider）；
 *   2) legacy 链路（stockEval.provider.ts）与 `rule` 节点 handler 共用同一份实现，避免两份逻辑漂移；
 *   3) 函数签名/行为与抽取前的私有方法逐行等价，抽取只做搬家、不改语义。
 */

/** 用权威行情覆盖 AI 可能写错的价/量/日期 */
export function backfillQuoteOnParsed(
  parsed: StockEvalParsed | null,
  quote: StockRealtimeQuote | null,
  identity: { code: string; name: string } | null,
): StockEvalParsed | null {
  if (!parsed) return parsed;
  if (identity?.code) parsed.code = identity.code;
  // 覆盖名称前先过滤乱码，避免外部行情（如新浪 GBK）乱码覆盖库表正确名称
  if (identity?.name && !isLikelyGarbledName(identity.name)) parsed.name = identity.name || parsed.name;
  if (!quote) return parsed;
  parsed.price = quote.price;
  parsed.changePct = quote.changePct;
  if (quote.volumeText) parsed.volume = quote.volumeText;
  if (quote.dataDate) parsed.dataDate = quote.dataDate;
  if (quote.name && !parsed.name && !isLikelyGarbledName(quote.name)) parsed.name = quote.name;
  return parsed;
}

export function backfillQuoteOnBundle(
  bundle: StockAiBundle | null,
  quote: StockRealtimeQuote | null,
  identity: { code: string; name: string } | null,
): StockAiBundle | null {
  if (!bundle?.stocks?.length) return bundle;
  const stock = bundle.stocks[0];
  if (identity?.code) stock.code = identity.code;
  // 覆盖名称前先过滤乱码，避免外部行情（如新浪 GBK）乱码覆盖库表正确名称
  if (identity?.name && !isLikelyGarbledName(identity.name)) stock.name = identity.name || stock.name;
  if (quote) {
    stock.price = quote.price;
    stock.currentPrice = quote.price;
    stock.changePct = quote.changePct;
    stock.volume = quote.volumeText || quote.volume;
    stock.dataDate = quote.dataDate;
    if (quote.name && !isLikelyGarbledName(quote.name)) stock.name = quote.name;
  }
  return bundle;
}

/** 用权威股东户数覆盖 parsed 字段，空值则保留 null（防止 AI 编造户数） */
export function backfillHolderOnParsed(
  parsed: StockEvalParsed | null,
  holder?: StockHolderInfo | null,
): StockEvalParsed | null {
  if (!parsed || !holder) return parsed;
  parsed.holderNum = holder.holderNum;
  parsed.holderNumChange = holder.changeNum;
  parsed.holderNumRatio = holder.changeRatio;
  parsed.holderDataDate = holder.endDate;
  return parsed;
}

/** 用权威股东户数覆盖 bundle.stocks[0] 字段 */
export function backfillHolderOnBundle(
  bundle: StockAiBundle | null,
  holder?: StockHolderInfo | null,
): StockAiBundle | null {
  if (!bundle?.stocks?.length || !holder) return bundle;
  const stock = bundle.stocks[0];
  stock.holderNum = holder.holderNum;
  stock.holderNumChange = holder.changeNum;
  stock.holderNumRatio = holder.changeRatio;
  stock.holderDataDate = holder.endDate;
  return bundle;
}

/** 用权威融资数据覆盖 parsed 字段，空值则保留 null（防止 AI 编造融资数值） */
export function backfillMarginOnParsed(
  parsed: StockEvalParsed | null,
  margin?: StockMarginInfo | null,
): StockEvalParsed | null {
  if (!parsed || !margin) return parsed;
  parsed.marginBalance = margin.marginBalance;
  parsed.marginBalanceChangePct = margin.marginBalanceChangePct;
  parsed.marginBuy = margin.marginBuy;
  parsed.shortBalance = margin.shortBalance;
  parsed.marginDataDate = margin.dataDate;
  return parsed;
}

/** 用权威融资数据覆盖 bundle.stocks[0] 字段 */
export function backfillMarginOnBundle(
  bundle: StockAiBundle | null,
  margin?: StockMarginInfo | null,
): StockAiBundle | null {
  if (!bundle?.stocks?.length || !margin) return bundle;
  const stock = bundle.stocks[0];
  stock.marginBalance = margin.marginBalance;
  stock.marginBalanceChangePct = margin.marginBalanceChangePct;
  stock.marginBuy = margin.marginBuy;
  stock.shortBalance = margin.shortBalance;
  stock.marginDataDate = margin.dataDate;
  return bundle;
}

/**
 * 战法维度权威回写：AI 只写 analysis，signal/values/direction 由服务端按统一信号契约回算。
 * 返回值同时写入 parsed.strategyAnalysis 与 bundle.stocks[0].strategyAnalysis（保持两处展示一致）。
 */
export function backfillStrategy(
  parsed: StockEvalParsed | null,
  bundle: StockAiBundle | null,
  metas: EnabledStrategyMeta[],
  signals: StrategySignals,
): StrategySignalResult[] {
  const src = parsed && Array.isArray(parsed.strategyAnalysis) ? parsed.strategyAnalysis : [];
  const analysisOf = (dim: string) => {
    const it = (src as any[]).find((x) => x?.dimension === dim);
    return it && typeof it.analysis === 'string' && it.analysis.trim() ? it.analysis : null;
  };
  const strategyAnalysis = strategyIndicatorService.buildStrategyAnalysis(metas, signals, analysisOf);
  if (parsed) parsed.strategyAnalysis = strategyAnalysis;
  const firstStock = bundle?.stocks?.[0];
  if (firstStock && typeof firstStock === 'object') firstStock.strategyAnalysis = strategyAnalysis;
  return strategyAnalysis;
}
