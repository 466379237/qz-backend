import { eq, and, isNull, like, or } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiModes, aiModels, stockPrices } from '../db/schema.js';
import { aiModeService } from './aiMode.service.js';
import { aiModelService } from './aiModel.service.js';
import { stockPriceService, type StockRealtimeQuote } from './stockPrice.service.js';
import { stockHolderService, type StockHolderInfo } from './stockHolder.service.js';
import { stockMarginService, type StockMarginInfo } from './stockMargin.service.js';
import { logger } from '../utils/logger.js';
import {
  STOCK_AI_MODE_CONFIG_KEY,
  STOCK_EVAL_AI_MODE_CONFIG_KEY,
  STOCK_EVAL_AI_MODEL_CONFIG_KEY,
  WATCHLIST_PURCHASE_AI_MODE_CONFIG_KEY,
  WATCHLIST_PURCHASE_AI_MODEL_CONFIG_KEY,
  sysConfigService,
} from './sysConfig.service.js';

/** 共用多 Agent 模式名 */
const SHARED_STOCK_AI_MODE_NAME = '股票AI测评（多角色）';
/** 旧单 Agent 测评模式名 */
const LEGACY_STOCK_EVAL_MODE_NAME = '股票测评查询';

/** 固定建议枚举 */
export const STOCK_EVAL_SUGGEST_VALUES = ['关注', '观望', '不建议'] as const;
export type StockEvalSuggest = (typeof STOCK_EVAL_SUGGEST_VALUES)[number];

/** 关注股购入检查建议枚举 */
export const WATCHLIST_PURCHASE_SUGGEST_VALUES = ['建议购入', '观望', '不购入'] as const;
export type WatchlistPurchaseSuggest = (typeof WATCHLIST_PURCHASE_SUGGEST_VALUES)[number];

/** 渠道商持仓检查建议枚举 */
export const CHANNEL_HOLDING_SUGGEST_VALUES = ['继续持有', '减仓', '卖出'] as const;
export type ChannelHoldingSuggest = (typeof CHANNEL_HOLDING_SUGGEST_VALUES)[number];

/** 购入检查专用模式名 */
export const WATCHLIST_PURCHASE_AI_MODE_NAME = '关注股购入检查';

export const STOCK_EVAL_VOLUME_CHANGE_VALUES = ['放量', '缩量', '平量'] as const;
export const STOCK_EVAL_STABILIZED_VALUES = ['是', '否', '不适用'] as const;
export const STOCK_EVAL_SECTOR_LINKED_VALUES = ['是', '否', '弱联动'] as const;

/** 四角色观点 */
export interface StockAiRoleViews {
  long?: string;
  short?: string;
  industry?: string;
  volume?: string;
}

/** 测评/复盘共用的单股结构化结果 */
export interface StockEvalParsed {
  code: string;
  name: string;
  price: number | null;
  changePct: number | null;
  volume: string;
  volumeChange: string;
  industry: string;
  dataDate: string;
  /** 综合评估摘要（兼容 assessment） */
  summary: string;
  assessment: string;
  advice: string;
  sectorAnalysis: string;
  sectorLinked: string;
  trendAnalysis: string;
  mainForceAnalysis: string;
  priceStabilized: string;
  suggest: StockEvalSuggest | string;
  reason: string;
  roleViews: StockAiRoleViews | null;
  /** 股东户数（权威回写）：本次户数 */
  holderNum: number | null;
  /** 股东户数较上期增减（绝对数） */
  holderNumChange: number | null;
  /** 股东户数增减百分比（%，负=减少/筹码集中） */
  holderNumRatio: number | null;
  /** 股东户数统计截止日 YYYY-MM-DD */
  holderDataDate: string | null;
  /** 融资余额（元，权威回写） */
  marginBalance: number | null;
  /** 融资余额环比变化（%，较前一交易日，正=上升） */
  marginBalanceChangePct: number | null;
  /** 融资买入额（元，权威回写） */
  marginBuy: number | null;
  /** 融券余额（元，权威回写） */
  shortBalance: number | null;
  /** 融资融券统计日期 YYYY-MM-DD */
  marginDataDate: string | null;
}

/** 复盘兼容包络 */
export interface StockAiBundle {
  summary?: Record<string, any> | null;
  stocks: Record<string, any>[];
  overallAnalysis?: string;
  suggestions?: string[];
}

export interface StockEvalAiQueryDto {
  keyword?: string;
}

/**
 * 股票测评 AI 查询服务
 * 优先使用复盘/测评共用模式，规范化 stocks[0] + bundle
 */
export class StockEvalService {
  /** 按配置键解析模式 */
  private async resolveModeByConfigKey(
    configKey: string,
    options?: { requireEnabled?: boolean },
  ) {
    const requireEnabled = options?.requireEnabled !== false;
    const db = getDb();
    const cfg = await sysConfigService.getByKey(configKey);
    if (!cfg || cfg.deletedAt || cfg.enabled === false || !cfg.configValue) return null;
    const modeId = parseInt(String(cfg.configValue), 10);
    if (!Number.isFinite(modeId) || modeId <= 0) return null;
    const [mode] = await db
      .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
      .from(aiModes)
      .where(and(eq(aiModes.id, modeId), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!mode) return null;
    if (requireEnabled && !mode.enabled) {
      throw new Error(`股票AI模式「${mode.modeName}」已停用，请在常用设置中切换为启用中的模式`);
    }
    return mode;
  }

  private async resolveModeByName(modeName: string, options?: { requireEnabled?: boolean }) {
    const requireEnabled = options?.requireEnabled !== false;
    const db = getDb();
    const [mode] = await db
      .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
      .from(aiModes)
      .where(and(eq(aiModes.modeName, modeName), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!mode) return null;
    if (requireEnabled && !mode.enabled) {
      throw new Error(`股票AI模式「${mode.modeName}」已停用，请在常用设置中切换为启用中的模式`);
    }
    return mode;
  }

  /**
   * 解析测评 AI 模式：stock_ai_mode_id → stock_eval_ai_mode_id → 共用模式名 → 旧测评名
   */
  async resolveStockEvalAiMode(options?: { requireEnabled?: boolean }) {
    const shared = await this.resolveModeByConfigKey(STOCK_AI_MODE_CONFIG_KEY, options);
    if (shared) return shared;
    const legacyCfg = await this.resolveModeByConfigKey(STOCK_EVAL_AI_MODE_CONFIG_KEY, options);
    if (legacyCfg) return legacyCfg;
    const sharedName = await this.resolveModeByName(SHARED_STOCK_AI_MODE_NAME, options);
    if (sharedName) return sharedName;
    const legacyName = await this.resolveModeByName(LEGACY_STOCK_EVAL_MODE_NAME, options);
    if (legacyName) return legacyName;
    throw new Error('未配置股票AI模式，请在常用设置中选择「股票AI模式（复盘/测评共用）」');
  }

  async resolveStockEvalAiModel() {
    const db = getDb();
    const cfg = await sysConfigService.getByKey(STOCK_EVAL_AI_MODEL_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && String(cfg.configValue || '').trim()) {
      const modelId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modelId) && modelId > 0) {
        const [model] = await db
          .select()
          .from(aiModels)
          .where(and(eq(aiModels.id, modelId), isNull(aiModels.deletedAt)))
          .limit(1);
        if (!model) {
          throw new Error('股票测评AI模型不存在或已删除，请在常用设置中重新选择');
        }
        if (!model.enabled) {
          throw new Error(`股票测评AI模型「${model.modelName}」已停用，请在常用设置中切换`);
        }
        return model;
      }
    }
    const fallback = await aiModelService.getDefaultEnabled();
    if (!fallback) {
      throw new Error('未配置可用的AI大模型，请先在 AI 设置中添加并启用默认模型');
    }
    return fallback;
  }

  /**
   * 解析关注股购入检查 AI 模式：
   * watchlist_purchase_ai_mode_id → stock_ai_mode_id →「关注股购入检查」→「股票AI测评（多角色）」
   */
  async resolveWatchlistPurchaseAiMode(options?: { requireEnabled?: boolean }) {
    const purchaseCfg = await this.resolveModeByConfigKey(WATCHLIST_PURCHASE_AI_MODE_CONFIG_KEY, options);
    if (purchaseCfg) return purchaseCfg;
    const shared = await this.resolveModeByConfigKey(STOCK_AI_MODE_CONFIG_KEY, options);
    if (shared) return shared;
    const purchaseName = await this.resolveModeByName(WATCHLIST_PURCHASE_AI_MODE_NAME, options);
    if (purchaseName) return purchaseName;
    const sharedName = await this.resolveModeByName(SHARED_STOCK_AI_MODE_NAME, options);
    if (sharedName) return sharedName;
    throw new Error('未配置关注股购入检查AI模式，请在常用设置中配置或先运行种子脚本');
  }

  /** 解析关注股购入检查模型：专用键 → 测评模型键 → 全局默认 */
  async resolveWatchlistPurchaseAiModel() {
    const db = getDb();
    const cfg = await sysConfigService.getByKey(WATCHLIST_PURCHASE_AI_MODEL_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && String(cfg.configValue || '').trim()) {
      const modelId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modelId) && modelId > 0) {
        const [model] = await db
          .select()
          .from(aiModels)
          .where(and(eq(aiModels.id, modelId), isNull(aiModels.deletedAt)))
          .limit(1);
        if (!model) {
          throw new Error('关注股购入检查AI模型不存在或已删除，请在常用设置中重新选择');
        }
        if (!model.enabled) {
          throw new Error(`关注股购入检查AI模型「${model.modelName}」已停用，请在常用设置中切换`);
        }
        return model;
      }
    }
    return this.resolveStockEvalAiModel();
  }

  /** 将测评/模型输出归一为购入检查枚举 */
  normalizePurchaseSuggest(value: string): WatchlistPurchaseSuggest | '' {
    const s = String(value || '').trim();
    if (!s) return '';
    if ((WATCHLIST_PURCHASE_SUGGEST_VALUES as readonly string[]).includes(s)) {
      return s as WatchlistPurchaseSuggest;
    }
    if (/不购入|不建议|回避|卖出|减持/.test(s)) return '不购入';
    if (/观望|中性|持有观察|谨慎/.test(s)) return '观望';
    if (/建议购入|购入|关注|买入|看好|增持/.test(s)) return '建议购入';
    return '';
  }

  /** 将测评/模型输出归一为渠道商持仓检查枚举（继续持有/减仓/卖出） */
  normalizeChannelHoldingSuggest(value: string): ChannelHoldingSuggest | '' {
    const s = String(value || '').trim();
    if (!s) return '';
    if ((CHANNEL_HOLDING_SUGGEST_VALUES as readonly string[]).includes(s)) {
      return s as ChannelHoldingSuggest;
    }
    if (/卖出|清仓|清掉|回避|不建议|不看好/.test(s)) return '卖出';
    if (/减仓|减半|部分卖出|减持|降低/.test(s)) return '减仓';
    if (/继续持有|持有|持股|看好|持有观察/.test(s)) return '继续持有';
    return '';
  }

  /** 从关键词解析 6 位代码 */
  private extractStockCode(keyword: string): string | null {
    const m = String(keyword || '').match(/(?<!\d)(\d{6})(?!\d)/);
    return m?.[1] || null;
  }

  /** 解析代码/名称：关键词代码 → stock_prices 名称匹配 */
  private async resolveStockIdentity(keyword: string): Promise<{ code: string; name: string } | null> {
    const kw = String(keyword || '').trim();
    if (!kw) return null;
    const db = getDb();
    const codeFromKw = this.extractStockCode(kw);
    if (codeFromKw) {
      const [row] = await db
        .select({
          stockCode: stockPrices.stockCode,
          stockName: stockPrices.stockName,
        })
        .from(stockPrices)
        .where(eq(stockPrices.stockCode, codeFromKw))
        .limit(1);
      const nameFromKw = kw.replace(codeFromKw, '').replace(/[|/\s]+/g, ' ').trim();
      return {
        code: codeFromKw,
        name: row?.stockName || nameFromKw || '',
      };
    }

    const safeName = kw.replace(/[%_\\]/g, '').slice(0, 32);
    const [byName] = await db
      .select({
        stockCode: stockPrices.stockCode,
        stockName: stockPrices.stockName,
      })
      .from(stockPrices)
      .where(
        or(
          eq(stockPrices.stockName, kw),
          safeName ? like(stockPrices.stockName, `%${safeName}%`) : eq(stockPrices.stockName, kw),
        ),
      )
      .limit(1);
    if (byName?.stockCode) {
      return { code: byName.stockCode, name: byName.stockName || kw };
    }
    return null;
  }

  /** 拉取权威行情；失败时仍返回身份信息供 AI 使用 */
  private async resolveMarketSnapshot(keyword: string): Promise<{
    identity: { code: string; name: string } | null;
    quote: StockRealtimeQuote | null;
  }> {
    const identity = await this.resolveStockIdentity(keyword);
    if (!identity?.code) {
      return { identity: null, quote: null };
    }
    try {
      const quote = await stockPriceService.getRealtimeQuote(identity.code);
      if (!quote.name && identity.name) quote.name = identity.name;
      if (!identity.name && quote.name) identity.name = quote.name;
      return { identity, quote };
    } catch (error: any) {
      logger.warn(`股票测评拉取实时行情失败: code=${identity.code}, error=${error?.message || error}`);
      return { identity, quote: null };
    }
  }

  buildUserInput(
    dto: StockEvalAiQueryDto,
    market?: { identity: { code: string; name: string } | null; quote: StockRealtimeQuote | null },
    holder?: StockHolderInfo | null,
    margin?: StockMarginInfo | null,
  ): string {
    const keyword = String(dto.keyword || '').trim();
    const lines = [
      `【单只股票测评】请分析以下股票（名称或代码）：${keyword}`,
    ];
    if (market?.identity?.code) {
      lines.push(`已解析：代码 ${market.identity.code}${market.identity.name ? `，名称 ${market.identity.name}` : ''}`);
    }
    if (market?.quote) {
      const q = market.quote;
      lines.push(
        [
          '【权威行情快照｜必须原样写入 stocks[0] 的 price/changePct/volume/dataDate，禁止改写为 0 或编造旧日期】',
          `code=${q.code}`,
          `name=${q.name || market.identity?.name || ''}`,
          `price=${q.price}`,
          `changePct=${q.changePct}`,
          `volume=${q.volumeText || q.volume}`,
          `prevClose=${q.prevClose}`,
          `dataDate=${q.dataDate}`,
          `dataTime=${q.dataTime}`,
        ].join('\n'),
      );
    } else {
      lines.push('【权威行情】暂未取到实时行情：price/changePct/volume/dataDate 填 null 或「暂无权威数据」，禁止编造。');
    }
    if (holder?.holderNum != null) {
      lines.push(
        [
          '【权威股东户数快照｜仅供 mainForceAnalysis/assessment 参考，不要编造】',
          `股东户数=${holder.holderNum}`,
          `较上期(上次 ${holder.preHolderNum ?? '未知'})变化 ${holder.changeNum ?? 0}（${holder.changeRatio ?? 0}%）`,
          holder.intervalChrate != null ? `区间涨跌幅=${holder.intervalChrate}%` : '',
          holder.avgHoldNum != null ? `户均持股=${holder.avgHoldNum}` : '',
          holder.endDate ? `统计截至=${holder.endDate}` : '',
          '筹码分析规则：股东户数越多→筹码越分散→主力越难拉升（偏空）；股东户数环比下降→筹码集中（偏多）；环比上升→筹码分散派发（偏空）。',
          '请将该维度计入主力分析与综合评估，但最终建议以整体为准。',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    } else {
      lines.push('【权威股东户数】暂无该股股东户数数据，不得编造户数，若需提及请说明数据缺失。');
    }
    if (margin?.marginBalance != null || margin?.marginBuy != null || margin?.shortBalance != null) {
      lines.push(
        [
          '【权威融资融券快照｜仅供 mainForceAnalysis/assessment 参考，不要编造】',
          margin.marginBalance != null ? `融资余额=${margin.marginBalance}（元）` : '',
          margin.marginBalanceChangePct != null ? `融资余额环比=${margin.marginBalanceChangePct}%（较前一交易日，正=上升）` : '',
          margin.marginBuy != null ? `融资买入额=${margin.marginBuy}（元）` : '',
          margin.shortBalance != null ? `融券余额=${margin.shortBalance}（元）` : '',
          margin.dataDate ? `统计日期=${margin.dataDate}` : '',
          '解读口径：融资余额上升/融资买入额放大→杠杆做多情绪偏多（利好）；融资余额下降→去杠杆偏空；融券余额高→做空压力偏空。',
          '请将该维度计入主力资金分析与综合评估，但最终建议以整体为准。',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    } else {
      lines.push('【权威融资融券】暂无该股融资融券数据，不得编造融资数值，若需提及请说明数据缺失。');
    }
    lines.push(
      '请四角色分别给出观点，并由汇总 Agent 输出统一 JSON（含 stocks[0] 的行情、板块联动、放缩量、企稳、roleViews、suggest 等字段）。',
      '最终是否加入关注由用户判断，你只给 suggest 建议。',
    );
    return lines.join('\n');
  }

  /** 用权威行情覆盖 AI 可能写错的价/量/日期 */
  private applyQuoteToParsed(
    parsed: StockEvalParsed | null,
    quote: StockRealtimeQuote | null,
    identity: { code: string; name: string } | null,
  ): StockEvalParsed | null {
    if (!parsed) return parsed;
    if (identity?.code) parsed.code = identity.code;
    if (identity?.name) parsed.name = identity.name || parsed.name;
    if (!quote) return parsed;
    parsed.price = quote.price;
    parsed.changePct = quote.changePct;
    if (quote.volumeText) parsed.volume = quote.volumeText;
    if (quote.dataDate) parsed.dataDate = quote.dataDate;
    if (quote.name && !parsed.name) parsed.name = quote.name;
    return parsed;
  }

  private applyQuoteToBundle(
    bundle: StockAiBundle | null,
    quote: StockRealtimeQuote | null,
    identity: { code: string; name: string } | null,
  ): StockAiBundle | null {
    if (!bundle?.stocks?.length) return bundle;
    const stock = bundle.stocks[0];
    if (identity?.code) stock.code = identity.code;
    if (identity?.name) stock.name = identity.name || stock.name;
    if (quote) {
      stock.price = quote.price;
      stock.currentPrice = quote.price;
      stock.changePct = quote.changePct;
      stock.volume = quote.volumeText || quote.volume;
      stock.dataDate = quote.dataDate;
      if (quote.name) stock.name = quote.name;
    }
    return bundle;
  }

  /** 用权威股东户数覆盖 parsed 字段，空值则保留 null（防止 AI 编造户数） */
  private applyHolderToParsed(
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
  private applyHolderToBundle(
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
  private applyMarginToParsed(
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
  private applyMarginToBundle(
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

  private extractJsonObject(text: string): Record<string, any> | null {
    const t = String(text || '').trim();
    if (!t) return null;
    try {
      const direct = JSON.parse(t);
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
    } catch { /* continue */ }
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence?.[1]) {
      try {
        const block = JSON.parse(fence[1].trim());
        if (block && typeof block === 'object' && !Array.isArray(block)) return block;
      } catch { /* continue */ }
    }
    const first = t.indexOf('{');
    const last = t.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        const sliced = JSON.parse(t.slice(first, last + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) return sliced;
      } catch { /* continue */ }
    }
    return null;
  }

  private pickString(raw: Record<string, any>, keys: string[]): string {
    for (const key of keys) {
      const v = raw[key];
      if (v === null || v === undefined) continue;
      const s = String(v).trim();
      if (s) return s;
    }
    return '';
  }

  private pickNumber(raw: Record<string, any>, keys: string[]): number | null {
    for (const key of keys) {
      const v = raw[key];
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      const s = String(v).replace(/%/g, '').replace(/,/g, '').trim();
      const n = Number(s);
      if (Number.isFinite(n)) return n;
    }
    return null;
  }

  private normalizeSuggest(value: string): string {
    const s = String(value || '').trim();
    if (!s) return '';
    if ((STOCK_EVAL_SUGGEST_VALUES as readonly string[]).includes(s)) return s;
    if (/不建议|回避|卖出|减持/.test(s)) return '不建议';
    if (/观望|中性|持有观察|谨慎/.test(s)) return '观望';
    if (/关注|建议关注|买入|看好|增持/.test(s)) return '关注';
    return s;
  }

  private normalizeVolumeChange(value: string): string {
    const s = String(value || '').trim();
    if (!s) return '';
    if ((STOCK_EVAL_VOLUME_CHANGE_VALUES as readonly string[]).includes(s)) return s;
    if (/放量|明显放量|放量上涨|放量下跌/.test(s)) return '放量';
    if (/缩量|明显缩量|地量/.test(s)) return '缩量';
    if (/平量|持平|相当|变化不大/.test(s)) return '平量';
    return s;
  }

  private normalizeSectorLinked(value: string): string {
    const s = String(value || '').trim();
    if (!s) return '';
    if ((STOCK_EVAL_SECTOR_LINKED_VALUES as readonly string[]).includes(s)) return s;
    if (/弱联动|部分联动|相关性弱|弱相关/.test(s)) return '弱联动';
    if (/^(是|有|联动|强联动|高度联动)/.test(s) || /联动明显|同步/.test(s)) return '是';
    if (/^(否|无|不联动|背离)/.test(s) || /走势背离|独立行情/.test(s)) return '否';
    return s;
  }

  private normalizePriceStabilized(value: string): string {
    const s = String(value || '').trim();
    if (!s) return '';
    if ((STOCK_EVAL_STABILIZED_VALUES as readonly string[]).includes(s)) return s;
    if (/不适用|未下跌|上涨中|横盘未跌/.test(s)) return '不适用';
    if (/^(是|已企稳|企稳)/.test(s) || /止跌|筑底|稳住/.test(s)) return '是';
    if (/^(否|未企稳|继续下跌)/.test(s) || /仍在下跌|破位/.test(s)) return '否';
    return s;
  }

  private normalizeRoleViews(raw: any): StockAiRoleViews | null {
    if (!raw || typeof raw !== 'object') return null;
    const views: StockAiRoleViews = {
      long: raw.long != null ? String(raw.long).trim() : '',
      short: raw.short != null ? String(raw.short).trim() : '',
      industry: raw.industry != null ? String(raw.industry).trim() : '',
      volume: raw.volume != null ? String(raw.volume).trim() : '',
    };
    if (!views.long && !views.short && !views.industry && !views.volume) return null;
    return views;
  }

  /** 从 parseResult / 文本中取出包络与单股 */
  extractBundleAndStock(raw: Record<string, any> | null, keyword = ''): {
    bundle: StockAiBundle | null;
    stockRaw: Record<string, any> | null;
  } {
    if (!raw || typeof raw !== 'object') {
      return { bundle: null, stockRaw: null };
    }
    if (Array.isArray(raw.stocks) && raw.stocks.length > 0) {
      const stocks = raw.stocks.filter((s) => s && typeof s === 'object');
      const bundle: StockAiBundle = {
        summary: raw.summary && typeof raw.summary === 'object' ? raw.summary : null,
        stocks,
        overallAnalysis: raw.overallAnalysis != null ? String(raw.overallAnalysis) : '',
        suggestions: Array.isArray(raw.suggestions) ? raw.suggestions.map((x) => String(x)) : [],
      };
      let stockRaw = stocks[0];
      const kw = keyword.trim();
      if (kw) {
        const matched = stocks.find((s) =>
          String(s.code || '') === kw || String(s.name || '').includes(kw),
        );
        if (matched) stockRaw = matched;
      }
      return { bundle, stockRaw };
    }
    // 扁平单股
    if (raw.code || raw.name || raw.suggest) {
      return {
        bundle: { summary: null, stocks: [raw], overallAnalysis: '', suggestions: [] },
        stockRaw: raw,
      };
    }
    return { bundle: null, stockRaw: null };
  }

  /**
   * 将单股原始对象规范为统一展示字段
   */
  normalizeParsed(raw: Record<string, any> | null | undefined, keyword = ''): {
    parsed: StockEvalParsed | null;
    parseOk: boolean;
    parseMessage: string;
  } {
    if (!raw || typeof raw !== 'object') {
      return { parsed: null, parseOk: false, parseMessage: '未能解析固定 JSON 结果' };
    }

    const code = this.pickString(raw, ['code', 'stockCode', 'symbol', '证券代码', '代码']);
    const name = this.pickString(raw, ['name', 'stockName', '证券名称', '名称']);
    const price = this.pickNumber(raw, ['price', 'latestPrice', 'currentPrice', 'close', '最新价']);
    const changePct = this.pickNumber(raw, ['changePct', 'chgPct', 'pctChg', 'changePercent', '涨跌幅']);
    const volumeNum = this.pickNumber(raw, ['volume', 'vol', 'turnoverVol', '成交量']);
    const volumeText = this.pickString(raw, ['volume', 'volumeText', 'vol', '成交量', '最近成交量']);
    const volume = volumeText || (volumeNum !== null ? String(volumeNum) : '');
    const volumeChange = this.normalizeVolumeChange(
      this.pickString(raw, ['volumeChange', 'volChange', 'volumeStatus', '放量缩量', '成交量变化']),
    );
    const industry = this.pickString(raw, ['industry', 'sector', 'board', '行业', '板块']);
    const dataDate = this.pickString(raw, ['dataDate', 'date', 'tradeDate', '数据日期']);
    const assessment = this.pickString(raw, ['assessment', 'summary', 'overview', '摘要', '简述', '综合评估']);
    const advice = this.pickString(raw, ['advice', '操作建议']);
    const sectorAnalysis = this.pickString(raw, ['sectorAnalysis', 'boardAnalysis', '板块分析', '行业分析']);
    const sectorLinked = this.normalizeSectorLinked(
      this.pickString(raw, ['sectorLinked', 'boardLinked', 'isLinked', '是否联动', '板块联动']),
    );
    const trendAnalysis = this.pickString(raw, ['trendAnalysis', 'trend', 'trendSummary', '趋势分析', '走势分析']);
    const mainForceAnalysis = this.pickString(raw, [
      'mainForceAnalysis', 'mainForce', 'capitalFlow', '主力分析', '主力资金', '资金分析',
    ]);
    const priceStabilized = this.normalizePriceStabilized(
      this.pickString(raw, ['priceStabilized', 'stabilized', '是否企稳', '企稳', '下跌企稳']),
    );
    const reason = this.pickString(raw, ['reason', 'analysis', '理由', '分析']);
    const suggest = this.normalizeSuggest(
      this.pickString(raw, ['suggest', 'recommendation', '建议']) || advice,
    );
    const roleViews = this.normalizeRoleViews(raw.roleViews);

    const parsed: StockEvalParsed = {
      code: code || (/^\d{6}$/.test(keyword.trim()) ? keyword.trim() : ''),
      name,
      price,
      changePct,
      volume,
      volumeChange,
      industry,
      dataDate,
      summary: assessment,
      assessment,
      advice: advice || reason,
      sectorAnalysis,
      sectorLinked,
      trendAnalysis,
      mainForceAnalysis,
      priceStabilized,
      suggest,
      reason: reason || advice,
      roleViews,
      holderNum: null,
      holderNumChange: null,
      holderNumRatio: null,
      holderDataDate: null,
      marginBalance: null,
      marginBalanceChangePct: null,
      marginBuy: null,
      shortBalance: null,
      marginDataDate: null,
    };

    const missing: string[] = [];
    if (!parsed.code) missing.push('code');
    if (!parsed.name) missing.push('name');
    if (!parsed.suggest && !parsed.advice && !parsed.assessment) missing.push('suggest/assessment');

    if (missing.length) {
      return {
        parsed,
        parseOk: false,
        parseMessage: `结构化结果缺少必要字段：${missing.join('、')}`,
      };
    }

    return { parsed, parseOk: true, parseMessage: 'ok' };
  }

  async query(dto: StockEvalAiQueryDto) {
    const keyword = String(dto.keyword || '').trim();
    if (!keyword) {
      throw new Error('请输入股票名称或代码');
    }
    const mode = await this.resolveStockEvalAiMode({ requireEnabled: true });
    const model = await this.resolveStockEvalAiModel();
    return this.runEval(keyword, mode, model);
  }

  /**
   * 关注股购入检查：按专用模式跑 AI，并将 suggest 归一为 建议购入/观望/不购入
   */
  async queryWatchlistPurchase(keyword: string) {
    const kw = String(keyword || '').trim();
    if (!kw) {
      throw new Error('请输入股票名称或代码');
    }
    const mode = await this.resolveWatchlistPurchaseAiMode({ requireEnabled: true });
    const model = await this.resolveWatchlistPurchaseAiModel();
    const result = await this.runEval(kw, mode, model, {
      extraLines: [
        '【任务】评估该关注股当前是否有购入必要。',
        'suggest 只能是：建议购入 / 观望 / 不购入（不要输出「关注/不建议」）。',
        '最终是否购入由用户确认，你只给 suggest 与 reason。',
      ],
    });
    if (result.parsed) {
      const mapped = this.normalizePurchaseSuggest(
        String(result.parsed.suggest || result.parsed.advice || ''),
      );
      result.parsed.suggest = mapped || result.parsed.suggest;
    }
    return result;
  }

  /**
   * 渠道商持仓检查：按股票测评模式跑 AI，并将 suggest 归一为 继续持有/减仓/卖出
   * @param keyword 股票名称或代码
   * @param contextName 渠道商名称（注入 AI 上下文，帮助判断是否继续持有）
   */
  async queryChannelHolding(keyword: string, contextName?: string) {
    const kw = String(keyword || '').trim();
    if (!kw) {
      throw new Error('请输入股票名称或代码');
    }
    const mode = await this.resolveStockEvalAiMode({ requireEnabled: true });
    const model = await this.resolveStockEvalAiModel();
    const result = await this.runEval(kw, mode, model, {
      extraLines: [
        `【背景】该股票为渠道商「${contextName || '未知'}」推荐的持仓，复盘时检查是否继续持有。`,
        '【任务】评估该股票当前是否应继续持有。',
        'suggest 只能是：继续持有 / 减仓 / 卖出（不要输出「关注/不建议/建议购入」）。',
        '最终是否继续持有由用户确认，你只给 suggest 与 reason。',
      ],
    });
    if (result.parsed) {
      const mapped = this.normalizeChannelHoldingSuggest(
        String(result.parsed.suggest || result.parsed.advice || ''),
      );
      result.parsed.suggest = mapped || result.parsed.suggest;
    }
    return result;
  }

  /** 核心测评执行：指定模式/模型 + 权威行情覆盖 */
  private async runEval(
    keyword: string,
    mode: { id: number; modeName: string },
    model: { id: number; modelName: string },
    options?: { extraLines?: string[] },
  ) {
    const market = await this.resolveMarketSnapshot(keyword);
    // 并行拉取股东户数（季度披露）与融资融券（交易日更新），失败/缺失时为空，不阻断分析
    let holder: StockHolderInfo | null = null;
    let margin: StockMarginInfo | null = null;
    if (market?.identity?.code) {
      [holder, margin] = await Promise.all([
        stockHolderService.getHolderInfo(market.identity.code).catch(() => null),
        stockMarginService.getMarginInfo(market.identity.code, market.identity.name).catch(() => null),
      ]);
    }
    let input = this.buildUserInput({ keyword }, market, holder, margin);
    if (options?.extraLines?.length) {
      input = `${input}\n${options.extraLines.join('\n')}`;
    }
    const result = await aiModeService.run(mode.id, {
      modelId: model.id,
      input,
    });

    const fromParse = result?.parseResult && typeof result.parseResult === 'object'
      ? (result.parseResult as Record<string, any>)
      : null;
    const fromText = this.extractJsonObject(result?.responseLog || '');
    const rawRoot = (fromParse && Array.isArray(fromParse.stocks)) ? fromParse : (fromText || fromParse);
    const { bundle: rawBundle, stockRaw } = this.extractBundleAndStock(rawRoot, keyword);
    const { parsed: rawParsed, parseOk, parseMessage } = this.normalizeParsed(
      stockRaw,
      market.identity?.code || keyword,
    );
    const parsed = this.applyQuoteToParsed(rawParsed, market.quote, market.identity);
    const bundle = this.applyQuoteToBundle(rawBundle, market.quote, market.identity);
    const parsedWithHolder = this.applyHolderToParsed(parsed, holder);
    const bundleWithHolder = this.applyHolderToBundle(bundle, holder);
    const parsedWithMargin = this.applyMarginToParsed(parsedWithHolder, margin);
    const bundleWithMargin = this.applyMarginToBundle(bundleWithHolder, margin);

    return {
      keyword,
      usedAiMode: { id: mode.id, modeName: mode.modeName },
      usedAiModel: { id: model.id, modelName: model.modelName },
      marketQuote: market.quote,
      holderInfo: holder,
      marginInfo: margin,
      result,
      parsed: parsedWithMargin,
      bundle: bundleWithMargin,
      parseOk,
      parseMessage,
    };
  }
}

export const stockEvalService = new StockEvalService();
