import { eq, and, isNull, like, or } from 'drizzle-orm';
import { getDb } from '../../../../config/database.js';
import { aiModes, aiModels, aiModeRuns, stockPrices } from '../../../../db/schema.js';
import { stockPool } from '../../../../db/schema.js';
import { aiModeService } from '../aiMode.provider.js';
import { aiModelService } from '../aiModel.provider.js';
import { stockPriceService, isLikelyGarbledName, type StockRealtimeQuote } from '../../../data-fetch/providers/stockPrice.provider.js';
import { stockHolderService, type StockHolderInfo, type StockHolderTrend } from '../../../data-fetch/providers/stockHolder.provider.js';
import { stockMarginService, type StockMarginInfo } from '../../../data-fetch/providers/stockMargin.provider.js';
import { dataFetch } from '../../../data-fetch/index.js';
import { hotspotSnapshotService } from '../../../data-fetch/providers/hotspotSnapshot.provider.js';
import { strategyIndicatorService } from '../strategyIndicator.provider.js';
import { dataAnalysis } from '../../index.js';
// 权威回写纯函数（拆解 T18）：legacy 链路与本文件调用同一份实现，`rule` 节点 handler 也复用它
import * as stockEvalAuthority from './stockEvalAuthority.js';
import { calcVolumeStats, calcMa3Ma8 } from '../../../../utils/techIndicators.js';
import { type StrategySignalResult } from '../../../../constants/strategyContract.js';
import { roundPriceByType } from '../../../../utils/securityType.js';
import { logger } from '../../../../utils/logger.js';
// B5 灰度分流：开关只读 sys_configs，工作流入口复用 P0 引擎（不在业务分支里硬编码开关）
import { runWorkflow } from '../../../ai-workflow/engine.js';
import { resolveModeLlmCallFactor } from '../../../ai-workflow/llmCallFactor.js';
import { resolveStockEvalRollout, STOCK_EVAL_WORKFLOW_KEY } from '../../../ai-workflow/rollout.service.js';
import { aiWorkflowRunService } from '../../../../services/aiWorkflowRun.service.js';
import type { WorkflowRunOutcome } from '../../../ai-workflow/types.js';
import { ENGINE_ERRORS, WorkflowError } from '../../../ai-workflow/types.js';
import {
  STOCK_AI_MODE_CONFIG_KEY,
  STOCK_EVAL_AI_MODE_CONFIG_KEY,
  STOCK_EVAL_AI_MODEL_CONFIG_KEY,
  WATCHLIST_PURCHASE_AI_MODE_CONFIG_KEY,
  WATCHLIST_PURCHASE_AI_MODEL_CONFIG_KEY,
  CHANNEL_HOLDING_AI_MODE_CONFIG_KEY,
  CHANNEL_HOLDING_AI_MODEL_CONFIG_KEY,
  sysConfigService,
} from '../../../../services/sysConfig.service.js';

/** 共用多 Agent 模式名 */
const SHARED_STOCK_AI_MODE_NAME = '股票AI测评（多角色）';
/** 旧单 Agent 测评模式名 */
const LEGACY_STOCK_EVAL_MODE_NAME = '股票测评查询';
/** 渠道商持仓检查「多维智库」新模式名（匹配时才注入增强三维度数据） */
const ENHANCED_CHANNEL_HOLDING_AI_MODE_NAME = '渠道商持仓检查（多维智库）';
/** 关注股购入检查「多维智库」新模式名（匹配时才注入增强三维度数据，与渠道商同构） */
const ENHANCED_WATCHLIST_PURCHASE_AI_MODE_NAME = '关注股购入检查（多维智库）';

/** 三维度增强数据的业务场景：文案口径随「续持判断」与「购入判断」微调，取数逻辑完全共用 */
type EnhancedThreeDimScene = 'channel-holding' | 'watchlist-purchase' | 'chat';

/** 固定建议枚举（定义在 constants/stockEval.ts，避免与工作流 handler 形成循环依赖） */
import {
  STOCK_EVAL_SECTOR_LINKED_VALUES,
  STOCK_EVAL_STABILIZED_VALUES,
  STOCK_EVAL_SUGGEST_VALUES,
  STOCK_EVAL_VOLUME_CHANGE_VALUES,
  type StockEvalSuggest,
} from '../../../../constants/stockEval.js';
export {
  STOCK_EVAL_SECTOR_LINKED_VALUES,
  STOCK_EVAL_STABILIZED_VALUES,
  STOCK_EVAL_SUGGEST_VALUES,
  STOCK_EVAL_VOLUME_CHANGE_VALUES,
  type StockEvalSuggest,
};
import {
  normalizePriceStabilizedValue,
  normalizeSectorLinkedValue,
  normalizeSuggestValue,
  normalizeVolumeChangeValue,
} from './stockEvalNormalize.js';

/** 关注股购入检查建议枚举 */
export const WATCHLIST_PURCHASE_SUGGEST_VALUES = ['建议购入', '观望', '不购入'] as const;
export type WatchlistPurchaseSuggest = (typeof WATCHLIST_PURCHASE_SUGGEST_VALUES)[number];

/** 渠道商持仓检查建议枚举 */
export const CHANNEL_HOLDING_SUGGEST_VALUES = ['继续持有', '减仓', '卖出'] as const;
export type ChannelHoldingSuggest = (typeof CHANNEL_HOLDING_SUGGEST_VALUES)[number];

/** 购入检查专用模式名 */
export const WATCHLIST_PURCHASE_AI_MODE_NAME = '关注股购入检查';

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
  /** 按战法维度的指标分析（统一信号契约，signal/values 由服务端权威回写，AI 只写 analysis） */
  strategyAnalysis: StrategySignalResult[] | null;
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
  /** 量能指标维度（多维智库模式输出） */
  volumeAnalysis?: { trend?: string; priceVolumeRelation?: string; fundFlow?: string; evidence?: string } | null;
  /** 启动战法匹配度维度（多维智库模式输出） */
  strategyMatch?: Array<{ strategy?: string; relationship?: string; match?: string; reason?: string; dataState?: string }> | null;
  /** 板块热度维度（多维智库模式输出） */
  sectorHeat?: { sector?: string; heat?: string; rotation?: string; evidence?: string } | null;
  /** 缺失/不足以支撑分析的信息标注 */
  missingInfo?: string[] | null;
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
 * 未知证券代码（M3 硬前置 2）：prepare 阶段拒绝，不建 run、0 次 LLM 调用。
 * category/errorCode 与 M2 第 3 条的失败类别口径一致（INVALID_DEFINITION = 参数/定义错误）。
 */
export class UnknownSecurityError extends Error {
  readonly category = 'INVALID_DEFINITION' as const;
  readonly errorCode = 'UNKNOWN_SECURITY_CODE';
  /** 原始输入关键词（用于定位具体那只票/名称） */
  readonly stockKeyword: string;

  constructor(stockKeyword: string, reason: string) {
    super(`无法识别的证券代码或名称「${stockKeyword}」：${reason}；已在 prepare 阶段拒绝，未进入 AI`);
    this.name = 'UnknownSecurityError';
    this.stockKeyword = stockKeyword;
  }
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
      throw new Error(`股票智能体「${mode.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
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
      throw new Error(`股票智能体「${mode.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
    }
    return mode;
  }

  /**
   * 解析测评 智能体：stock_ai_mode_id → stock_eval_ai_mode_id → 共用模式名 → 旧测评名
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
    throw new Error('未配置股票智能体，请在常用设置中选择「股票智能体（复盘/测评共用）」');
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
   * 解析关注股购入检查 智能体：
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
    throw new Error('未配置关注股购入检查智能体，请在常用设置中配置或先运行种子脚本');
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

  /**
   * 解析渠道商持仓检查 智能体：
   * channel_holding_ai_mode_id → stock_ai_mode_id →「股票AI测评（多角色）」→ 旧测评名
   */
  async resolveChannelHoldingAiMode(options?: { requireEnabled?: boolean }) {
    const chCfg = await this.resolveModeByConfigKey(CHANNEL_HOLDING_AI_MODE_CONFIG_KEY, options);
    if (chCfg) return chCfg;
    return this.resolveStockEvalAiMode(options);
  }

  /** 解析渠道商持仓检查模型：专用键 → 测评模型键 → 全局默认 */
  async resolveChannelHoldingAiModel() {
    const db = getDb();
    const cfg = await sysConfigService.getByKey(CHANNEL_HOLDING_AI_MODEL_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && String(cfg.configValue || '').trim()) {
      const modelId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modelId) && modelId > 0) {
        const [model] = await db
          .select()
          .from(aiModels)
          .where(and(eq(aiModels.id, modelId), isNull(aiModels.deletedAt)))
          .limit(1);
        if (!model) {
          throw new Error('渠道商持仓检查AI模型不存在或已删除，请在常用设置中重新选择');
        }
        if (!model.enabled) {
          throw new Error(`渠道商持仓检查AI模型「${model.modelName}」已停用，请在常用设置中切换`);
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

  /**
   * 未知证券代码前置拒绝（M3 硬前置 2）
   *
   * 判定口径（双条件取「或」，避免误伤）：
   *   A. 基础表存在性：stock_prices 或 stock_pool（未删除）中存在该 6 位代码；
   *   B. 行情探测：实时行情能返回有效价格。
   * 两者任一命中即放行；只有两者都「确定性未命中」才拒绝。
   *
   * 为什么不按代码段位白名单拒绝：北交所（4/8/92 开头）、ETF（51/159）、可转债（11/12）
   * 与新上市股票都可能不在基础表中，按段位拒绝会误伤；本口径只认「实际存在」。
   *
   * 误判风险（已评估）：
   *   - 误拒（合法股被拒）：新上市且基础表尚未入库，同时行情源返回空/解析失败。
   *     缓解：只有行情错误文案属于「无效/无法解析/不存在」才判 not_found；
   *     网络超时、限流等不确定错误一律放行（宁可多花一次调用，不误伤真股票）。
   *   - 漏放（非法码进入引擎）：基础表缓存里残留已退市代码，或行情源对非法码返回了价格。
   *     基础表本身是权威快照，残留概率低，且此时仍由后续行情/LLM 兜底。
   *   - 停牌股：行情可能无有效价，但基础表存在 → A 命中放行，不会误拒。
   *
   * 失败语义：抛 UnknownSecurityError（category=INVALID_DEFINITION，
   * errorCode=UNKNOWN_SECURITY_CODE，stockKeyword=原始输入），
   * 在 prepare 阶段抛出，因此不建 run、0 次 LLM 调用。
   */
  async assertResolvableSecurity(keyword: string): Promise<void> {
    const kw = String(keyword || '').trim();
    const code = this.extractStockCode(kw);
    if (!code) {
      // 无 6 位代码：按名称解析（stock_prices → stock_pool），解析不出才拒绝
      const identity = await this.resolveStockIdentity(kw);
      if (!identity?.code) throw new UnknownSecurityError(kw, '名称未在基础表中找到');
      return;
    }

    if (await this.securityExistsInBaseTable(code)) return;

    const probe = await this.probeSecurityQuote(code);
    if (probe === 'ok') return;
    if (probe === 'unavailable') {
      // 行情源不可用属于不确定状态：放行，避免把真股票误判为不存在
      logger.warn(`[security-guard] 行情源不可用，跳过未知代码拒绝: keyword=${kw}, code=${code}`);
      return;
    }
    throw new UnknownSecurityError(kw, '基础表与行情探测均未命中');
  }

  /** 基础表存在性：stock_prices（行情快照缓存）或 stock_pool（股池，未删除） */
  private async securityExistsInBaseTable(code: string): Promise<boolean> {
    const db = getDb();
    const [priceRow] = await db
      .select({ stockCode: stockPrices.stockCode })
      .from(stockPrices)
      .where(eq(stockPrices.stockCode, code))
      .limit(1);
    if (priceRow) return true;
    const [poolRow] = await db
      .select({ stockCode: stockPool.stockCode })
      .from(stockPool)
      .where(and(eq(stockPool.stockCode, code), isNull(stockPool.deletedAt)))
      .limit(1);
    return Boolean(poolRow);
  }

  /**
   * 行情探测三态：
   *   ok         有有效价格 → 存在
   *   not_found  确定性未命中（返回空价/解析失败/无效代码）→ 可拒绝
   *   unavailable 网络/限流/超时等不确定错误 → 不可据此拒绝
   */
  private async probeSecurityQuote(code: string): Promise<'ok' | 'not_found' | 'unavailable'> {
    try {
      const quote = await stockPriceService.getRealtimeQuote(code);
      const price = Number(quote?.price);
      if (Number.isFinite(price) && price > 0) return 'ok';
      return 'not_found';
    } catch (error: any) {
      const message = String(error?.message || '');
      if (/无法解析|无效|不存在|no such|empty|not found/i.test(message)) return 'not_found';
      return 'unavailable';
    }
  }

  /** 解析代码/名称：关键词代码 → stock_prices 名称匹配 */
  /** 解析股票身份（代码/名称 → 代码+名称）；聊天等外部调用方复用 */
  async resolveStockIdentity(keyword: string): Promise<{ code: string; name: string } | null> {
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

    // 名称兜底：stock_prices 表仅缓存少量常用股，用户输入自选/持仓股名称时
    // 从 stock_pool 股池表（名称→代码映射）补充解析，避免权威数据（行情/战法）全空
    const [byPoolName] = await db
      .select({
        stockCode: stockPool.stockCode,
        stockName: stockPool.stockName,
      })
      .from(stockPool)
      .where(
        and(
          isNull(stockPool.deletedAt),
          or(
            eq(stockPool.stockName, kw),
            safeName ? like(stockPool.stockName, `%${safeName}%`) : eq(stockPool.stockName, kw),
          ),
        ),
      )
      .limit(1);
    if (byPoolName?.stockCode) {
      return { code: byPoolName.stockCode, name: byPoolName.stockName || kw };
    }
    return null;
  }

  /** 拉取权威行情；失败时仍返回身份信息供 AI 使用（聊天复用） */
  async resolveMarketSnapshot(keyword: string): Promise<{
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
    holderTrend?: StockHolderTrend | null,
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
    // 筹码概览块（多期股东户数趋势 + 筹码集中度 + 户均持股金额，统一提示词）
    lines.push(stockHolderService.buildChipContextBlock(holderTrend ?? null));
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

  /** 用权威行情覆盖 AI 可能写错的价/量/日期（实现见 stockEvalAuthority.ts） */
  private applyQuoteToParsed(
    parsed: StockEvalParsed | null,
    quote: StockRealtimeQuote | null,
    identity: { code: string; name: string } | null,
  ): StockEvalParsed | null {
    return stockEvalAuthority.backfillQuoteOnParsed(parsed, quote, identity);
  }

  private applyQuoteToBundle(
    bundle: StockAiBundle | null,
    quote: StockRealtimeQuote | null,
    identity: { code: string; name: string } | null,
  ): StockAiBundle | null {
    return stockEvalAuthority.backfillQuoteOnBundle(bundle, quote, identity);
  }

  /** 用权威股东户数覆盖 parsed 字段，空值则保留 null（防止 AI 编造户数） */
  private applyHolderToParsed(
    parsed: StockEvalParsed | null,
    holder?: StockHolderInfo | null,
  ): StockEvalParsed | null {
    return stockEvalAuthority.backfillHolderOnParsed(parsed, holder);
  }

  /** 用权威股东户数覆盖 bundle.stocks[0] 字段 */
  private applyHolderToBundle(
    bundle: StockAiBundle | null,
    holder?: StockHolderInfo | null,
  ): StockAiBundle | null {
    return stockEvalAuthority.backfillHolderOnBundle(bundle, holder);
  }

  /** 用权威融资数据覆盖 parsed 字段，空值则保留 null（防止 AI 编造融资数值） */
  private applyMarginToParsed(
    parsed: StockEvalParsed | null,
    margin?: StockMarginInfo | null,
  ): StockEvalParsed | null {
    return stockEvalAuthority.backfillMarginOnParsed(parsed, margin);
  }

  /** 用权威融资数据覆盖 bundle.stocks[0] 字段 */
  private applyMarginToBundle(
    bundle: StockAiBundle | null,
    margin?: StockMarginInfo | null,
  ): StockAiBundle | null {
    return stockEvalAuthority.backfillMarginOnBundle(bundle, margin);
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

  /**
   * 清洗 AI 返回的「模板占位说明文字」。
   * 成因：多角色模式的提示词示例 JSON 把字段含义说明作为「值」（如「建议理由（白话）」「综合评估（白话，先结论）」），
   * 模型有时会把它原样复刻进结果。此处把这类纯示意占位置空，避免透出到前端。
   * 保守策略：仅当整句与模板占位逐字一致，或以「（白话…）」结尾且前缀无句读/数字时置空，不误删真实分析。
   */
  /** 清洗 AI 模板占位文案；暴露为 public 供 review.service 组装展示字段时二次兜底 */
  cleanPlaceholderText(value: string): string {
    const s = String(value || '').trim();
    if (!s) return '';
    // 1) 与多角色/测评模式示例逐字一致的整体占位
    const verbatim = [
      '建议理由（白话）',
      '建议理由（白话，先结论再原因）',
      '操作建议（白话，仅参考）',
      '综合评估（白话，先结论）',
      '一句话摘要（白话，先结论）',
      '多头观点摘要（白话）',
      '空头观点摘要（白话）',
      '行业观点摘要（白话）',
      '成交量观点摘要（白话）',
      '板块分析与是否联动说明（白话）',
      '趋势分析（白话）',
      '主力分析（白话）',
      '成交量分析（白话）',
    ];
    if (verbatim.includes(s)) return '';
    // 2) 一般化模板占位：以「（白话…）」结尾且前缀为纯说明词（不含句读/数字），视作占位
    if (/^[\u4e00-\u9fa5A-Za-z（）·]+（白话[^）]*）$/.test(s) && !/[，。；：！？0-9%]/.test(s)) {
      return '';
    }
    return s;
  }

  private normalizeSuggest(value: string): string {
    return normalizeSuggestValue(value);
  }

  private normalizeVolumeChange(value: string): string {
    return normalizeVolumeChangeValue(value);
  }

  private normalizeSectorLinked(value: string): string {
    return normalizeSectorLinkedValue(value);
  }

  private normalizePriceStabilized(value: string): string {
    return normalizePriceStabilizedValue(value);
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

  /**
   * 从 parseResult / 文本中取出包络与单股
   *
   * 单股输入时的 stocks 收敛放在 stockEvalAuthority.convergeSingleStockBundle（与工作流回写节点共用同一实现），
   * 此处只负责把包络解出来再交给它，避免两条路径各写一份收敛逻辑。
   */
  extractBundleAndStock(raw: Record<string, any> | null, keyword = ''): {
    bundle: StockAiBundle | null;
    stockRaw: Record<string, any> | null;
  } {
    if (!raw || typeof raw !== 'object') {
      return { bundle: null, stockRaw: null };
    }
    let bundle: StockAiBundle | null = null;
    if (Array.isArray(raw.stocks) && raw.stocks.length > 0) {
      const stocks = raw.stocks.filter((s) => s && typeof s === 'object');
      bundle = {
        summary: raw.summary && typeof raw.summary === 'object' ? raw.summary : null,
        stocks,
        overallAnalysis: raw.overallAnalysis != null ? String(raw.overallAnalysis) : '',
        suggestions: Array.isArray(raw.suggestions) ? raw.suggestions.map((x) => String(x)) : [],
      };
    } else if (raw.code || raw.name || raw.suggest) {
      // 扁平单股
      bundle = { summary: null, stocks: [raw], overallAnalysis: '', suggestions: [] };
    }
    if (!bundle) return { bundle: null, stockRaw: null };

    const conv = stockEvalAuthority.convergeSingleStockBundle(bundle, keyword);
    if (conv.reason === 'no_match' || conv.reason === 'ambiguous') {
      // 明确兜底：单股意图但输出未唯一命中，记录告警后按「候选首条」继续，不静默、不丢失多股包络
      logger.warn(
        `[stock-eval] 单股输入未能唯一匹配：keyword=${keyword}, reason=${conv.reason}, 候选=${conv.matchedCount}`,
      );
    }
    return { bundle: conv.bundle, stockRaw: conv.stockRaw };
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
    const assessment = this.cleanPlaceholderText(this.pickString(raw, ['assessment', 'summary', 'overview', '摘要', '简述', '综合评估']));
    const advice = this.cleanPlaceholderText(this.pickString(raw, ['advice', '操作建议']));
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
    const reason = this.cleanPlaceholderText(this.pickString(raw, ['reason', 'analysis', '理由', '分析']));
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
      // 战法维度透传：AI 原始 strategyAnalysis（每项 { dimension, analysis }），signal/values 由服务端权威回写
      strategyAnalysis:
        Array.isArray(raw.strategyAnalysis) && raw.strategyAnalysis.length ? raw.strategyAnalysis : null,
      holderNum: null,
      holderNumChange: null,
      holderNumRatio: null,
      holderDataDate: null,
      marginBalance: null,
      marginBalanceChangePct: null,
      marginBuy: null,
      shortBalance: null,
      marginDataDate: null,
      // 多维智库模式：透传三个维度结构与缺失标注（后续展示层按命中字段渲染）
      volumeAnalysis:
        raw.volumeAnalysis && typeof raw.volumeAnalysis === 'object' ? raw.volumeAnalysis : null,
      strategyMatch:
        Array.isArray(raw.strategyMatch) && raw.strategyMatch.length ? raw.strategyMatch : null,
      sectorHeat:
        raw.sectorHeat && typeof raw.sectorHeat === 'object' ? raw.sectorHeat : null,
      missingInfo:
        Array.isArray(raw.missingInfo) && raw.missingInfo.length
          ? raw.missingInfo.map((x: any) => String(x)).filter(Boolean)
          : null,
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

  async query(dto: StockEvalAiQueryDto, userId: number) {
    const keyword = String(dto.keyword || '').trim();
    if (!keyword) {
      throw new Error('请输入股票名称或代码');
    }
    const mode = await this.resolveStockEvalAiMode({ requireEnabled: true });
    const model = await this.resolveStockEvalAiModel();

    // 灰度判定每次请求重读 sys_configs（无进程缓存）；未命中就是原样走旧路径（AC-01 / AC-03）
    const rollout = await resolveStockEvalRollout(userId);
    if (!rollout.useWorkflow) {
      return this.runEval(keyword, mode, model, undefined, userId);
    }
    return this.runWorkflowEval(keyword, mode, model, userId, rollout.fallbackPolicy);
  }

  /**
   * 工作流路径（灰度命中时唯一分流分支）
   * 上下文取数与提示词拼装与 legacy 完全共用（buildWorkflowInput），差异只在执行载体。
   */
  private async runWorkflowEval(
    keyword: string,
    mode: { id: number; modeName: string },
    model: { id: number; modelName: string },
    userId: number,
    fallbackPolicy: 'legacy_on_error' | 'fail_fast',
  ) {
    const prepared = await this.buildWorkflowInput(keyword, userId);
    const input = {
      keyword,
      prompt: prepared.prompt,
      authority: {
        identity: prepared.market?.identity ?? null,
        quote: prepared.market?.quote ?? null,
        holder: prepared.holder,
        margin: prepared.margin,
        strategy: {
          metas: prepared.strategyMetas,
          signals: prepared.strategyBlock?.signals ?? null,
        },
      },
    };

    let outcome: WorkflowRunOutcome | null = null;
    let thrown: any = null;
    try {
      // 个股/ETF/转债可能走多角色模式：1 个 llm 节点 = 角色数+1 次，
      // 预检按真实次数传，避免按节点数低估后被运行时闸门拦在半路
      const modeFactor = await resolveModeLlmCallFactor(mode.id);
      outcome = await runWorkflow({
        workflowKey: STOCK_EVAL_WORKFLOW_KEY,
        userId,
        input,
        bizKey: keyword,
        triggerType: 'API',
        expectedLlmCalls: modeFactor.factor,
      });
    } catch (error: any) {
      // 定义缺失 / handler 未注册等「建 run 之前」的失败也按同一回落策略处理
      thrown = error;
      logger.warn(`[ai-workflow] 工作流执行异常: keyword=${keyword}, error=${error?.message || error}`);
    }

    if (outcome?.status === 'SUCCESS') {
      // 顺序必须与 legacy 一致：先按未落库的 signals 回写并生成响应，再落战法副作用。
      // persistMaDiffHistory 会就地改写 signals.diffChange/prevDiffPct（「较昨日放大/缩小」），
      // 若先落库再回写，本次响应会带出 legacy 下一次才会出现的取值，造成 L1 权威字段分叉。
      const response = await this.buildWorkflowResponse(keyword, mode, model, prepared, outcome);
      await this.persistStrategySideEffects(userId, prepared);
      return response;
    }

    const errorCode = outcome?.errorCode
      ?? (Number.isFinite(Number(thrown?.code)) ? Number(thrown.code) : null);
    const errorMessage = outcome?.errorMessage ?? String(thrown?.message || '');

    // 配额类失败（MAX_STEPS / MAX_LLM_CALLS / MAX_COST_YUAN / 预检不足）不回落：
    // legacy 会再花一整轮，等于双倍付费
    if (fallbackPolicy === 'fail_fast' || outcome?.fallbackBlocked) {
      if (thrown) throw thrown;
      // 用引擎错误类型抛出，保留 2001 + errorCode，避免控制器把业务失败当 5000
      throw WorkflowError.from(
        ENGINE_ERRORS.MAX_STEPS,
        `AI 工作流执行失败（${outcome?.fallbackBlocked ?? 'fail_fast'}）: ${errorMessage || '未知原因'}`,
      );
    }

    // legacy_on_error：自动回落旧路径，run 记 fallback_used=1 且保留原 error_code（拆解 T23）
    if (outcome) {
      await aiWorkflowRunService.markFallbackUsed(outcome.runId).catch((error: any) => {
        logger.warn(`[ai-workflow] 标记 fallback_used 失败: runId=${outcome!.runId}, error=${error?.message || error}`);
      });
    }
    const legacy = await this.runEval(keyword, mode, model, undefined, userId);
    return {
      ...legacy,
      fallbackUsed: true,
      workflowRunId: outcome?.runId ?? null,
      workflowError: { code: errorCode, message: errorMessage || null },
    };
  }

  /**
   * 工作流入参与 legacy 共用的上下文构建（同一份取数/拼装，避免两条路径口径漂移）
   * 只读快照，不写库；副作用统一放在 query() 外层与 persistStrategySideEffects。
   */
  private async buildWorkflowInput(keyword: string, userId: number) {
    // 硬前置 2：未知代码在取数与建 run 之前拒绝，避免白花一次 LLM 调用
    await this.assertResolvableSecurity(keyword);
    const market = await this.resolveMarketSnapshot(keyword);
    let holderTrend: StockHolderTrend | null = null;
    let margin: StockMarginInfo | null = null;
    if (market?.identity?.code) {
      [holderTrend, margin] = await Promise.all([
        stockHolderService.getHolderTrend(market.identity.code).catch(() => null),
        stockMarginService.getMarginInfo(market.identity.code, market.identity.name).catch(() => null),
      ]);
    }
    const holder = holderTrend?.latest ?? null;
    const strategyMetas = userId ? await strategyIndicatorService.getEnabledStrategyMetas(userId) : [];
    const code = market?.identity?.code || '';
    const strategyBlock = code
      ? (await dataAnalysis.strategy.analyzeBlock({
          code,
          userId: userId || 0,
          strategyKeys: strategyMetas,
        }))
      : { text: '', signals: null };

    let prompt = this.buildUserInput({ keyword }, market, holderTrend, margin);
    if (strategyMetas.length) {
      const keyList = strategyMetas.map((s) => s.strategyKey).join('|');
      const strategyLines: string[] = [];
      if (strategyBlock.text) strategyLines.push(strategyBlock.text);
      const dimHint = strategyIndicatorService.buildStrategyDimHint(strategyMetas);
      if (dimHint) strategyLines.push(dimHint);
      strategyLines.push(
        `strategyAnalysis 为数组：${strategyMetas.length} 个战法维度对象，每项 { "dimension": "<固定键>", "analysis": "<≤50字白话>" }（统一信号契约，signal 与 values 字段由服务端回填，你无需输出）；dimension 仅限固定键 ${keyList}（含义见「战法维度说明」）；仅基于输入【战法维度权威快照】判断，快照缺失或数值缺失时该项 analysis 输出 null；数值由服务端权威回写，AI 禁止编造。`,
      );
      prompt = `${prompt}\n${strategyLines.join('\n')}`;
    }

    return { market, holderTrend, holder, margin, strategyMetas, strategyBlock, prompt };
  }

  /** 与 legacy runEval 尾部同口径的战法副作用落库（best-effort，失败不阻塞主流程） */
  private async persistStrategySideEffects(
    userId: number,
    prepared: Awaited<ReturnType<StockEvalService['buildWorkflowInput']>>,
  ): Promise<void> {
    const signals = prepared.strategyBlock?.signals;
    const metas = prepared.strategyMetas;
    const market = prepared.market;
    if (!signals || !metas.length || !market) return;
    const code = market.identity?.code || '';
    if (!code) return;
    await strategyIndicatorService.persistStrategyDirections(
      userId || 0,
      code,
      market.identity?.name || '',
      metas,
      signals,
      market.quote?.dataDate || null,
    );
    const enabledKeys = new Set(metas.map((s) => s.strategyKey));
    if (enabledKeys.has('ma3ma8') && signals.ma3 != null && market.quote?.dataDate) {
      await strategyIndicatorService.persistMaDiffHistory(
        userId || 0,
        code,
        market.identity?.name || '',
        market.quote.dataDate,
        signals,
      );
    }
  }

  /** 工作流成功响应：与 legacy 同构的字段 + workflowRunId / fallbackUsed */
  private async buildWorkflowResponse(
    keyword: string,
    mode: { id: number; modeName: string },
    model: { id: number; modelName: string },
    prepared: Awaited<ReturnType<StockEvalService['buildWorkflowInput']>>,
    outcome: WorkflowRunOutcome,
  ) {
    const out = outcome.output && typeof outcome.output === 'object' ? outcome.output : {};
    const bundle = out.bundle && Array.isArray(out.bundle.stocks) ? out.bundle : null;
    const stockRaw = (bundle?.stocks?.[0] && typeof bundle.stocks[0] === 'object')
      ? bundle.stocks[0]
      : (out.parsed && typeof out.parsed === 'object' ? out.parsed : null);

    // B6 逻辑分叉修复：legacy 的 parsed 是 normalizeParsed 产出的固定 33 字段骨架，
    // 工作流图的 backfill 节点只做权威回写、不做展示骨架归一。此处必须复用同一套
    // normalizeParsed + 同序权威回写，否则 parsed 语义（字段集合/parseOk/parseMessage）会分叉。
    const normalized = this.normalizeParsed(stockRaw, keyword);
    const quoted = this.applyQuoteToParsed(normalized.parsed, prepared.market?.quote ?? null, prepared.market?.identity);
    const withHolder = this.applyHolderToParsed(quoted, prepared.holder);
    const withMargin = this.applyMarginToParsed(withHolder, prepared.margin);
    if (withMargin && prepared.strategyMetas.length && prepared.strategyBlock?.signals) {
      stockEvalAuthority.backfillStrategy(
        withMargin,
        bundle,
        prepared.strategyMetas,
        prepared.strategyBlock.signals,
      );
    }

    // legacy 的 result 是 aiModeService.run 的完整返回（前端用它做失败兜底与原始文本回退），
    // 工作流路径按 llm 节点记录的 aiModeRunId 回查同一行，保持 result 语义一致。
    const result = await this.loadWorkflowAiModeResult(out.aiModeRunId);

    return {
      keyword,
      usedAiMode: { id: mode.id, modeName: mode.modeName },
      usedAiModel: { id: model.id, modelName: model.modelName },
      marketQuote: prepared.market?.quote ?? null,
      holderInfo: prepared.holder,
      marginInfo: prepared.margin,
      result,
      parsed: withMargin,
      bundle,
      parseOk: normalized.parseOk,
      parseMessage: normalized.parseMessage,
      workflowRunId: outcome.runId,
      workflowRunNo: outcome.runNo,
      fallbackUsed: false,
    };
  }

  /** 按 run id 回查 ai_mode_runs，组装与 legacy result 同形的对象（查不到返回 null） */
  private async loadWorkflowAiModeResult(aiModeRunId: unknown) {
    const id = Number(aiModeRunId);
    if (!Number.isFinite(id) || id <= 0) return null;
    try {
      const db = getDb();
      const rows = await db.select().from(aiModeRuns).where(eq(aiModeRuns.id, id)).limit(1);
      const row = rows[0];
      if (!row) return null;
      let parseResult: Record<string, any> | null = null;
      if (row.parseResult) {
        try {
          parseResult = JSON.parse(String(row.parseResult));
        } catch {
          parseResult = null;
        }
      }
      return {
        run: row,
        parseStatus: row.parseStatus,
        parseResult,
        responseLog: row.responseLog ?? '',
        errorMessage: row.errorMessage ?? null,
      };
    } catch (error: any) {
      logger.warn(`[ai-workflow] 回查 ai_mode_runs 失败: id=${id}, error=${error?.message || error}`);
      return null;
    }
  }

  /**
   * 关注股购入检查：按专用模式跑 AI，并将 suggest 归一为 建议购入/观望/不购入
   */
  async queryWatchlistPurchase(keyword: string, userId: number) {
    const kw = String(keyword || '').trim();
    if (!kw) {
      throw new Error('请输入股票名称或代码');
    }
    const mode = await this.resolveWatchlistPurchaseAiMode({ requireEnabled: true });
    const model = await this.resolveWatchlistPurchaseAiModel();
    const extraLines = this.watchlistPurchaseExtraLines();
    // 仅当所选模式为关注股「多维智库」时注入增强三维度数据（量能/战法/板块热度），与渠道商持仓检查同构；原模式行为保持不变
    if (mode?.modeName === ENHANCED_WATCHLIST_PURCHASE_AI_MODE_NAME) {
      const enhanced = await this.buildEnhancedThreeDimContext(kw, 'watchlist-purchase');
      extraLines.push(...enhanced);
    }
    const result = await this.runEval(kw, mode, model, {
      extraLines,
    }, userId);
    if (result.parsed) {
      const mapped = this.normalizePurchaseSuggest(
        String(result.parsed.suggest || result.parsed.advice || ''),
      );
      result.parsed.suggest = mapped || result.parsed.suggest;
    }
    return result;
  }

  /** 关注股购入检查的固定任务提示词（legacy 与工作流逐项入参共用一份，避免口径漂移） */
  private watchlistPurchaseExtraLines(): string[] {
    return [
      '【任务】评估该关注股当前是否有购入必要。',
      'suggest 只能是：建议购入 / 观望 / 不购入（不要输出「关注/不建议」）。',
      '最终是否购入由用户确认，你只给 suggest 与 reason。',
    ];
  }

  /**
   * 关注股购入检查（工作流逐项入参）：与 queryWatchlistPurchase 同口径的取数与提示词拼装
   *
   * 只读快照、不写库；batch 容器内只负责把 prompt 透传给 llm 节点。
   * 返回的 prepared 由 service 持有，用于结果还原与战法副作用落库。
   */
  async prepareWatchlistPurchaseWorkflowItem(
    keyword: string,
    userId: number,
    mode?: { id: number; modeName: string } | null,
  ) {
    const prepared = await this.buildWorkflowInput(keyword, userId);
    const extraLines = this.watchlistPurchaseExtraLines();
    if (mode?.modeName === ENHANCED_WATCHLIST_PURCHASE_AI_MODE_NAME) {
      extraLines.push(...(await this.buildEnhancedThreeDimContext(keyword, 'watchlist-purchase')));
    }
    const prompt = extraLines.length ? `${prepared.prompt}\n${extraLines.join('\n')}` : prepared.prompt;
    return { prompt, prepared };
  }

  /**
   * 工作流路径结果还原：复用 legacy runEval 尾部的同一套 normalize + 权威回写
   *
   * 图里 llm 节点只产出模型原始解析结果，展示骨架与快照回写必须在这里补齐，
   * 否则 parsed 字段集合/取值会与 legacy 分叉。
   */
  async buildWatchlistPurchaseEvalFromRun(
    keyword: string,
    prepared: Awaited<ReturnType<StockEvalService['buildWorkflowInput']>>,
    parseResult: unknown,
    responseLog: string | null,
  ) {
    const fromParse = parseResult && typeof parseResult === 'object'
      ? (parseResult as Record<string, any>)
      : null;
    const fromText = this.extractJsonObject(responseLog || '');
    const rawRoot = (fromParse && Array.isArray(fromParse.stocks)) ? fromParse : (fromText || fromParse);
    const { bundle: rawBundle, stockRaw } = this.extractBundleAndStock(rawRoot, keyword);
    const { parsed: rawParsed, parseOk, parseMessage } = this.normalizeParsed(
      stockRaw,
      prepared.market?.identity?.code || keyword,
    );
    const parsed = this.applyQuoteToParsed(rawParsed, prepared.market?.quote ?? null, prepared.market?.identity);
    const bundle = this.applyQuoteToBundle(rawBundle, prepared.market?.quote ?? null, prepared.market?.identity);
    const parsedWithHolder = this.applyHolderToParsed(parsed, prepared.holder);
    const bundleWithHolder = this.applyHolderToBundle(bundle, prepared.holder);
    const parsedWithMargin = this.applyMarginToParsed(parsedWithHolder, prepared.margin);
    const bundleWithMargin = this.applyMarginToBundle(bundleWithHolder, prepared.margin);

    if (prepared.strategyBlock?.signals && parsedWithMargin && prepared.strategyMetas.length) {
      stockEvalAuthority.backfillStrategy(
        parsedWithMargin,
        bundleWithMargin,
        prepared.strategyMetas,
        prepared.strategyBlock.signals,
      );
    }
    if (parsedWithMargin) {
      const mapped = this.normalizePurchaseSuggest(
        String(parsedWithMargin.suggest || parsedWithMargin.advice || ''),
      );
      parsedWithMargin.suggest = mapped || parsedWithMargin.suggest;
    }

    return { parsed: parsedWithMargin, bundle: bundleWithMargin, parseOk, parseMessage };
  }

  /** 工作流路径战法副作用落库（best-effort；与 legacy 同口径） */
  async persistWatchlistPurchaseSideEffects(
    userId: number,
    prepared: Awaited<ReturnType<StockEvalService['buildWorkflowInput']>>,
  ): Promise<void> {
    await this.persistStrategySideEffects(userId, prepared);
  }

  /** 工作流路径回读 ai_mode_runs 原始解析结果（parseResult 已 JSON.parse，查不到返回空） */
  async loadWatchlistPurchaseRunRaw(
    aiModeRunId: unknown,
  ): Promise<{ parseResult: any; responseLog: string | null }> {
    const result = await this.loadWorkflowAiModeResult(aiModeRunId);
    return {
      parseResult: result?.parseResult ?? null,
      responseLog: result?.responseLog ?? null,
    };
  }

  /**
   * 渠道商持仓检查：按渠道商专属模式跑 AI，并将 suggest 归一为 继续持有/减仓/卖出
   * 匹配「渠道商持仓检查（多维智库）」模式时注入量能/战法/板块热度增强数据
   * @param keyword 股票名称或代码
   * @param contextName 渠道商名称（注入 AI 上下文，帮助判断是否继续持有）
   */
  async queryChannelHolding(keyword: string, contextName: string | undefined, userId: number) {
    const kw = String(keyword || '').trim();
    if (!kw) {
      throw new Error('请输入股票名称或代码');
    }
    const mode = await this.resolveChannelHoldingAiMode({ requireEnabled: true });
    const model = await this.resolveChannelHoldingAiModel();
    const extraLines = this.channelHoldingExtraLines(contextName);
    // 仅当所选模式为「多维智库」时注入增强三维度数据（量能/战法/板块热度），原模式行为保持不变
    if (mode?.modeName === ENHANCED_CHANNEL_HOLDING_AI_MODE_NAME) {
      const enhanced = await this.buildEnhancedThreeDimContext(kw, 'channel-holding');
      extraLines.push(...enhanced);
    }
    const result = await this.runEval(kw, mode, model, {
      extraLines,
    }, userId);
    if (result.parsed) {
      const mapped = this.normalizeChannelHoldingSuggest(
        String(result.parsed.suggest || result.parsed.advice || ''),
      );
      result.parsed.suggest = mapped || result.parsed.suggest;
    }
    return result;
  }

  /** 渠道商持仓检查的固定任务提示词（legacy 与工作流逐项入参共用一份，避免口径漂移） */
  private channelHoldingExtraLines(contextName: string | undefined): string[] {
    return [
      `【背景】该股票为渠道商「${contextName || '未知'}」推荐的持仓，复盘时检查是否继续持有。`,
      '【任务】评估该股票当前是否应继续持有。',
      '【枚举强约束】suggest 只能且必须为「继续持有 / 减仓 / 卖出」三者之一；禁止输出本模式示例中的「关注/观望/不建议」等其它词，违规视为未分析。',
      '最终是否继续持有由用户确认，你只给 suggest 与 reason。',
    ];
  }

  /**
   * 渠道商持仓检查（工作流逐项入参）：与 queryChannelHolding 同口径的取数与提示词拼装
   *
   * 只读快照、不写库；batch 容器内只负责把 prompt 透传给 llm 节点。
   * 返回的 prepared 由 service 持有，用于结果还原与战法副作用落库。
   */
  async prepareChannelHoldingWorkflowItem(
    keyword: string,
    contextName: string | undefined,
    userId: number,
    mode?: { id: number; modeName: string } | null,
  ) {
    const prepared = await this.buildWorkflowInput(keyword, userId);
    const extraLines = this.channelHoldingExtraLines(contextName);
    if (mode?.modeName === ENHANCED_CHANNEL_HOLDING_AI_MODE_NAME) {
      extraLines.push(...(await this.buildEnhancedThreeDimContext(keyword, 'channel-holding')));
    }
    const prompt = extraLines.length ? `${prepared.prompt}\n${extraLines.join('\n')}` : prepared.prompt;
    return { prompt, prepared };
  }

  /**
   * 工作流路径结果还原：复用 legacy runEval 尾部的同一套 normalize + 权威回写
   *
   * 图里 llm 节点只产出模型原始解析结果，展示骨架与快照回写必须在这里补齐，
   * 否则 parsed 字段集合/取值会与 legacy 分叉。
   */
  async buildChannelHoldingEvalFromRun(
    keyword: string,
    prepared: Awaited<ReturnType<StockEvalService['buildWorkflowInput']>>,
    parseResult: unknown,
    responseLog: string | null,
  ) {
    const fromParse = parseResult && typeof parseResult === 'object'
      ? (parseResult as Record<string, any>)
      : null;
    const fromText = this.extractJsonObject(responseLog || '');
    const rawRoot = (fromParse && Array.isArray(fromParse.stocks)) ? fromParse : (fromText || fromParse);
    const { bundle: rawBundle, stockRaw } = this.extractBundleAndStock(rawRoot, keyword);
    const { parsed: rawParsed, parseOk, parseMessage } = this.normalizeParsed(
      stockRaw,
      prepared.market?.identity?.code || keyword,
    );
    const parsed = this.applyQuoteToParsed(rawParsed, prepared.market?.quote ?? null, prepared.market?.identity);
    const bundle = this.applyQuoteToBundle(rawBundle, prepared.market?.quote ?? null, prepared.market?.identity);
    const parsedWithHolder = this.applyHolderToParsed(parsed, prepared.holder);
    const bundleWithHolder = this.applyHolderToBundle(bundle, prepared.holder);
    const parsedWithMargin = this.applyMarginToParsed(parsedWithHolder, prepared.margin);
    const bundleWithMargin = this.applyMarginToBundle(bundleWithHolder, prepared.margin);

    if (prepared.strategyBlock?.signals && parsedWithMargin && prepared.strategyMetas.length) {
      stockEvalAuthority.backfillStrategy(
        parsedWithMargin,
        bundleWithMargin,
        prepared.strategyMetas,
        prepared.strategyBlock.signals,
      );
    }
    if (parsedWithMargin) {
      const mapped = this.normalizeChannelHoldingSuggest(
        String(parsedWithMargin.suggest || parsedWithMargin.advice || ''),
      );
      parsedWithMargin.suggest = mapped || parsedWithMargin.suggest;
    }

    return { parsed: parsedWithMargin, bundle: bundleWithMargin, parseOk, parseMessage };
  }

  /** 工作流路径战法副作用落库（best-effort；与 legacy 同口径） */
  async persistChannelHoldingSideEffects(
    userId: number,
    prepared: Awaited<ReturnType<StockEvalService['buildWorkflowInput']>>,
  ): Promise<void> {
    await this.persistStrategySideEffects(userId, prepared);
  }

  /** 工作流路径回读 ai_mode_runs 原始解析结果（parseResult 已 JSON.parse，查不到返回空） */
  async loadChannelHoldingRunRaw(
    aiModeRunId: unknown,
  ): Promise<{ parseResult: any; responseLog: string | null }> {
    const result = await this.loadWorkflowAiModeResult(aiModeRunId);
    return {
      parseResult: result?.parseResult ?? null,
      responseLog: result?.responseLog ?? null,
    };
  }

  /**
   * 构建「多维智库」三维度增强数据块（渠道商续持检查 / 关注股购入检查共用）
   * 将量能（成交量趋势/量价/融资融券）、启动战法匹配度（均线38战法）、板块热度（热点快照 + 个股行业）注入 AI 上下文。
   * 所有数值只取权威数据源（日K/热点快照/融资融券），取不到的维度明确标注「暂无法获取」，禁止编造。
   * @param scene channel-holding=续持口径（利于续持/出货减仓）；watchlist-purchase=购入口径（启动潜力/建仓时机）
   */
  /** 三维度增强上下文（渠道商续持 / 关注股购入 / 聊天问答共用） */
  async buildEnhancedThreeDimContext(
    keyword: string,
    scene: EnhancedThreeDimScene,
  ): Promise<string[]> {
    const identity = await this.resolveStockIdentity(keyword);
    const purposeLine =
      scene !== 'channel-holding'
        ? '【增强三维度数据】仅供判断建议购入/观望/不购入时使用；数值只能取自下列权威快照，禁止编造或改写；缺少的维度在输出中标注「暂无法获取」。'
        : '【增强三维度数据】仅供判断继续持有/减仓/卖出时使用；数值只能取自下列权威快照，禁止编造或改写；缺少的维度在输出中标注「暂无法获取」。';
    const lines: string[] = [purposeLine];

    // 个股行业/概念：来自股池 stock_pool.industry（多选逗号分隔），取不到为 null
    let industry: string | null = null;
    if (identity?.code) {
      const db = getDb();
      const [row] = await db
        .select({ industry: stockPool.industry })
        .from(stockPool)
        .where(and(eq(stockPool.stockCode, identity.code), isNull(stockPool.deletedAt)))
        .limit(1);
      industry = row?.industry || null;
    }

    if (!identity?.code) {
      lines.push(
        '【标的解析】未能从输入解析出股票代码：量能、战法、板块热度三维度均须标注「暂无法获取」；仅可基于用户输入的行情快照做定性判断，禁止编造任何数值。',
      );
      lines.push(this.buildSectorHeatContext(industry, scene));
      lines.push(this.buildFundFlowContext());
      lines.push('【增强三维度数据结束】');
      return lines;
    }

    // 一、量能指标：日K 计算量比 / 5-10日均量 / 量价关系 + 融资融券
    // 量能与38战法两块共用同一份日K：只经门面拉取一次（失败/空K线解包为 []），避免重复请求行情源
    const klineRes = await dataFetch.kline.getDaily({ code: identity.code, limit: 60 });
    const klines = klineRes.success ? klineRes.data : [];
    let volumeBlock: string;
    if (!klines.length) {
      volumeBlock = '【量能指标】日K 获取失败：量比/均量维度标注「暂无法获取」，禁止编造。';
    } else {
      const vol = calcVolumeStats(klines);
      const lastDate = String((klines[klines.length - 1] as any).date || '');
      if (vol && Number.isFinite(vol.volume)) {
        const ratio5 = vol.ratio5 != null ? vol.ratio5.toFixed(2) : 'null';
        const ratio10 = vol.ratio10 != null ? vol.ratio10.toFixed(2) : 'null';
        volumeBlock = [
          '【量能指标｜权威日K】',
          `最新成交量=${vol.volume}（股）`,
          `5日均量=${vol.avg5 != null ? vol.avg5.toFixed(0) : 'null'}、10日均量=${vol.avg10 != null ? vol.avg10.toFixed(0) : 'null'}`,
          `量比(vs5日)=${ratio5}、量比(vs10日)=${ratio10}（>1放量、<1缩量）`,
          `K线截至交易日=${lastDate || 'null'}`,
          '解读：放量上涨→资金进场偏多；放量下跌→出货偏空；缩量回调→恐慌抛压小可观察。',
        ].join('\n');
      } else {
        volumeBlock = '【量能指标】日K 有效成交量不足：量比/均量维度标注「暂无法获取」，禁止编造。';
      }
    }
    lines.push(volumeBlock);
    lines.push(this.buildFundFlowContext());

    // 二、启动战法匹配度：均线38战法（MA3/MA8）从日K确定性计算（复用上方同一份日K，不再重复拉取）
    try {
      const ma = calcMa3Ma8(klines);
      const ma3 = ma.ma3;
      const ma8 = ma.ma8;
      const n = ma3.length;
      const last3 = n ? ma3[n - 1] : null;
      const last8 = n ? ma8[n - 1] : null;
      const prev3 = n > 1 ? ma3[n - 2] : null;
      const prev8 = n > 1 ? ma8[n - 2] : null;
      if (last3 != null && last8 != null) {
        const cross = last3 >= last8 ? 'MA3在MA8上方' : 'MA3在MA8下方';
        const rising = prev3 != null && last3 >= prev3;
        // 解读口径随业务场景区分：续持判断 vs 购入（建仓时机）判断
        const interpretation =
          scene !== 'channel-holding'
            ? '解读：MA3上行并维持于MA8上方=38战法多头雏形、具启动潜力，可考虑建仓；MA3下穿走弱=不满足、不购入/回避。'
            : '解读：MA3上行并维持于MA8上方=38战法多头雏形、具启动潜力；MA3下穿走弱=不满足、回避。';
        lines.push(
          [
            '【启动战法匹配度｜均线38战法｜权威日K】',
            `MA3=${roundPriceByType(last3, identity.code)}、MA8=${roundPriceByType(last8, identity.code)}（较昨日：MA3 ${prev3 != null ? (rising ? '上行' : '下行') : 'null'} / MA8 ${prev8 != null ? (last8 >= prev8 ? '上行' : '下行') : 'null'}）`,
            `关系：${cross}${last3 === last8 ? '' : `，间距 ${roundPriceByType(Math.abs(last3 - last8), identity.code)}（约${((Math.abs(last3 - last8) / last8) * 100).toFixed(2)}%）`}`,
            interpretation,
            '数值由服务端权威回写，AI 只做匹配度描述，禁止改写数值。',
          ].join('\n'),
        );
      } else {
        const insufficientLine =
          scene !== 'channel-holding'
            ? '【启动战法匹配度】日K 窗口不足（<8根）：均线38战法维度标注「数据不足/暂无法获取」。'
            : '【启动战法匹配度】日K 窗口不足（<8根）：均线38战法维度标注「数据不足/暂无法获取」；回跌线套餐需警戒/撤离价，本接口未提供→标注「数据不足/不适用」。';
        lines.push(insufficientLine);
      }
    } catch (error: any) {
      logger.warn(`三维度增强战法数据获取失败: scene=${scene}, code=${identity.code}, error=${error?.message || error}`);
      lines.push('【启动战法匹配度】日K 获取失败：均线38战法维度标注「暂无法获取」，禁止编造。');
    }

    // 三、板块热度：热点快照 + 个股行业
    lines.push(this.buildSectorHeatContext(industry, scene));

    lines.push('【增强三维度数据结束】');
    return lines;
  }

  /** 板块热度上下文块（含无快照禁止编造回退）；解读口径随续持/购入场景区分 */
  private buildSectorHeatContext(industry: string | null, scene: EnhancedThreeDimScene = 'channel-holding'): string {
    const industryLine = industry
      ? `【个股板块归属】板块=${industry}（来自股池，联动判断板块热度；若下方热点榜未出现该板块，须标注该板块当前未入榜、热度待观察）`
      : '【个股板块归属】未获取到该股板块（stock_pool.industry 为空），板块联动维度须标注「暂无法获取」。';
    const interpretation =
      scene !== 'channel-holding'
        ? '解读：若个股所属板块进入涨幅榜或在推荐板块内→板块热度高、利于建仓；否则标注该板块未入榜、热度待观察。'
        : '解读：若个股所属板块进入涨幅榜或在推荐板块内→板块热度高、利于续持；否则标注该板块未入榜。';
    return `${hotspotSnapshotService.buildSectorHeatBlock('today')}\n${industryLine}\n${interpretation}`;
  }

  /** 资金流向上下文块：主力净流入暂无权威源，明确标注不编造 */
  private buildFundFlowContext(): string {
    return '【资金流向】主力资金净流入：暂无本项目可依赖的权威数据源，须在输出中标注「暂无法获取」，禁止编造净流入数值。融资融券维度沿用上方权威融资融券快照。';
  }

  /** 核心测评执行：指定模式/模型 + 权威行情覆盖 + 战法维度权威回写 */
  private async runEval(
    keyword: string,
    mode: { id: number; modeName: string },
    model: { id: number; modelName: string },
    options?: { extraLines?: string[] },
    userId?: number,
  ) {
    // 硬前置 2：legacy 与工作流共用同一道校验，未知代码在此拒绝（0 次 LLM、不建 run）
    await this.assertResolvableSecurity(keyword);
    const market = await this.resolveMarketSnapshot(keyword);
    // 并行拉取筹码概览趋势（多期股东户数，季度披露）与融资融券（交易日更新），失败/缺失时为空，不阻断分析
    let holderTrend: StockHolderTrend | null = null;
    let margin: StockMarginInfo | null = null;
    if (market?.identity?.code) {
      [holderTrend, margin] = await Promise.all([
        stockHolderService.getHolderTrend(market.identity.code).catch(() => null),
        stockMarginService.getMarginInfo(market.identity.code, market.identity.name).catch(() => null),
      ]);
    }
    const holder = holderTrend?.latest ?? null;
    // 战法维度：启用战法清单 + 权威快照（回跌线/38战法/MACD/MACD快速），与复盘口径一致、一处修改处处同步
    const strategyMetas = userId ? await strategyIndicatorService.getEnabledStrategyMetas(userId) : [];
    const code = market?.identity?.code || '';
    // 统一经 data-analysis 门面获取战法权威快照（text + signals），与原 buildStrategyAuthorityBlock 语义等价
    const strategyBlock = code
      ? (await dataAnalysis.strategy.analyzeBlock({
          code,
          userId: userId || 0,
          strategyKeys: strategyMetas,
        }))
      : { text: '', signals: null };

    let input = this.buildUserInput({ keyword }, market, holderTrend, margin);
    // 战法维度提示词：快照 + 维度说明 + 输出约束（无启用战法时整段剔除）
    if (strategyMetas.length) {
      const keyList = strategyMetas.map((s) => s.strategyKey).join('|');
      const strategyLines: string[] = [];
      if (strategyBlock.text) strategyLines.push(strategyBlock.text);
      const dimHint = strategyIndicatorService.buildStrategyDimHint(strategyMetas);
      if (dimHint) strategyLines.push(dimHint);
      strategyLines.push(
        `strategyAnalysis 为数组：${strategyMetas.length} 个战法维度对象，每项 { "dimension": "<固定键>", "analysis": "<≤50字白话>" }（统一信号契约，signal 与 values 字段由服务端回填，你无需输出）；dimension 仅限固定键 ${keyList}（含义见「战法维度说明」）；仅基于输入【战法维度权威快照】判断，快照缺失或数值缺失时该项 analysis 输出 null；数值由服务端权威回写，AI 禁止编造。`,
      );
      input = `${input}\n${strategyLines.join('\n')}`;
    }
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

    // 战法维度权威回写（AI 只写 analysis，signal/values 由服务端回写；与复盘口径一致）
    // 拉取失败/无 code/无启用战法时 strategyAnalysis 保持 null，不阻断 AI 主流程
    if (strategyBlock?.signals && parsedWithMargin && strategyMetas.length) {
      stockEvalAuthority.backfillStrategy(
        parsedWithMargin,
        bundleWithMargin,
        strategyMetas,
        strategyBlock.signals,
      );
      // 战法方向落库（每股×每战法最新一条，供个股详情/首页多空模块复用；best-effort）
      await strategyIndicatorService.persistStrategyDirections(
        userId || 0,
        code || parsedWithMargin.code || '',
        market.identity?.name || parsedWithMargin.name || '',
        strategyMetas,
        strategyBlock.signals,
        market.quote?.dataDate || null,
      );
      // 38战法 MA3/MA8 相差历史持久化（best-effort，失败不阻塞）
      const enabledKeys = new Set(strategyMetas.map((s) => s.strategyKey));
      if (enabledKeys.has('ma3ma8') && strategyBlock.signals.ma3 != null && market?.quote?.dataDate) {
        await strategyIndicatorService.persistMaDiffHistory(
          userId || 0,
          code || parsedWithMargin.code,
          market.identity?.name || parsedWithMargin.name,
          market.quote.dataDate,
          strategyBlock.signals,
        );
      }
    }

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
