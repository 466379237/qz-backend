import { eq, and, desc, count, isNull, gt, ne, isNotNull, inArray, or, sql, lt, asc } from 'drizzle-orm';
import { generateUuid } from '../../../../utils/uuid.js';
import { getDb } from '../../../../config/database.js';
import { reviewRecords, reviewHoldings, holdingSnapshots, aiModes, watchlist, channels, channelStocks, stockPool, clearedHoldingsHistory, stockMaDiffHistory, investmentEvents, investmentEventStocks, sectorMa38Score, tradingRounds } from '../../../../db/schema.js';
import { stockLookupService } from '../../../data-fetch/providers/stockLookup.provider.js';
import { logger } from '../../../../utils/logger.js';
import { aiModeService, resolveSinglePassRolesGate } from '../aiMode.provider.js';
import { aiModelService } from '../aiModel.provider.js';
import {
  REVIEW_AI_MODE_CONFIG_KEY,
  STOCK_AI_MODE_CONFIG_KEY,
  ETF_AI_MODE_CONFIG_KEY,
  CB_AI_MODE_CONFIG_KEY,
  sysConfigService,
} from '../../../../services/sysConfig.service.js';
import {
  classifySecurityType,
  inferAiModeSecurityType,
  SECURITY_TYPE_LABEL,
  SECURITY_TYPE_FOCUS,
} from '../../../../utils/securityType.js';
import { MissingQuoteError, type MissingQuoteItem } from '../../../../utils/missingQuoteError.js';
import type { CreateReviewDto, UpdateReviewDto, SavePersonalReviewsDto, ReviewEventItem } from '../../../../types/index.js';
import { investmentEventReviewService } from '../../../../services/investmentEventReview.service.js';
import { dataFetch } from '../../../data-fetch/index.js';
import { stockHolderService } from '../../../data-fetch/providers/stockHolder.provider.js';
import { stockMarginService } from '../../../data-fetch/providers/stockMargin.provider.js';
import { marketBreadthService } from '../../../data-fetch/providers/marketBreadth.provider.js';
import { hotspotSnapshotService } from '../../../data-fetch/providers/hotspotSnapshot.provider.js';
import { stockSectorService } from '../../../data-fetch/providers/stockSector.provider.js';
import { buildTechIndicatorSnapshot, FUNCTIONAL_DIMENSION_HINT } from '../techIndicatorSnapshot.provider.js';
import { stockPoolService } from '../../../../services/stockPool.service.js';
import { activeEtfService } from './activeEtf.provider.js';
import {
  stockEvalService,
  WATCHLIST_PURCHASE_SUGGEST_VALUES,
  CHANNEL_HOLDING_SUGGEST_VALUES,
  type WatchlistPurchaseSuggest,
  type ChannelHoldingSuggest,
} from './stockEval.provider.js';
import { isLikelyGarbledName } from '../../../data-fetch/providers/stockPrice.provider.js';
import { channelService } from '../../../../services/channel.service.js';
import { investmentEventService } from '../../../../services/investmentEvent.service.js';
import { memosService } from '../../../../services/memos.service.js';
import { buildMemoContextBlock } from '../../../ai-workflow/reviewMemoContext.js';
import { watchlistService } from '../../../../services/watchlist.service.js';
import {
  getLatestMap,
  isCheckFreshForNow,
  markSuccess,
  parseReusableResult,
  type StockCheckLatestRow,
} from '../../../../services/stockCheckLatest.service.js';
import { watchlistParamRefreshService } from '../../../../services/watchlistParamRefresh.service.js';
import { stopLossWatchService } from '../../../../services/stopLossWatch.service.js';
import { strategyIndicatorService, type EnabledStrategyMeta, type StrategySignals } from '../strategyIndicator.provider.js';
import { boardMa38ScoreService } from './boardMa38Score.provider.js';
import { runWorkflow, resolveWorkflowBatchMaxItems } from '../../../ai-workflow/engine.js';
import {
  WATCHLIST_PURCHASE_WORKFLOW_KEY,
  CHANNEL_HOLDING_WORKFLOW_KEY,
  REVIEW_OVERVIEW_WORKFLOW_KEY,
  REVIEW_STOCK_WORKFLOW_KEY,
} from '../../../ai-workflow/rollout.service.js';
import type { WorkflowRunOutcome } from '../../../ai-workflow/types.js';
import { resolveModeLlmCallFactor } from '../../../ai-workflow/llmCallFactor.js';
import { reviewThemeService } from '../../../../services/reviewTheme.service.js';
import {
  buildFailureOutcome,
  buildSuccessOutcome,
  classifyFailureCategory,
  type AiFailureCategory,
  type AiOutcome,
} from '../../../ai-workflow/aiOutcome.js';
import {
  buildScoreDeltas,
  inferLegacyScoredIds,
  isAllAnalyzed,
  selectRetryIndexes,
} from '../../../../utils/watchlistCheckPolicy.js';

/**
 * 关注股购入检查的「不可跳过」错误码：
 * 命中后继续逐只扇出只会让每一项都失败（余额/配额/定义问题），必须整批中止并交给前端弹框说明。
 * 普通单只失败（LLM_OUTPUT_INVALID / NODE_FAILED / DATA_FETCH）不在其中：跳过该股、记日志、继续剩余项。
 */
const FATAL_WATCHLIST_PURCHASE_ERROR_CODES = new Set<string>([
  'LLM_PROVIDER_ERROR',
  'MAX_LLM_CALLS_EXCEEDED',
  'MAX_STEPS_EXCEEDED',
  'MAX_COST_YUAN_EXCEEDED',
  'QUOTA_PREFLIGHT_EXCEEDED',
  'QUOTA_DAILY_EXCEEDED',
  'INVALID_DEFINITION',
  'HANDLER_NOT_REGISTERED',
  'BATCH_SOURCE_INVALID',
  'BATCH_MAX_ITEMS_EXCEEDED',
]);

/** 由引擎错误码判定致命错误类别；未命中返回 null（可逐股跳过） */
function classifyWatchlistFatalError(
  errorCode: string,
  message: string,
): WatchlistPurchaseAiFatalError | null {
  if (!FATAL_WATCHLIST_PURCHASE_ERROR_CODES.has(errorCode)) return null;
  const category: WatchlistPurchaseAiFatalError['category'] = errorCode.startsWith('QUOTA_')
    || errorCode === 'MAX_LLM_CALLS_EXCEEDED'
    || errorCode === 'MAX_STEPS_EXCEEDED'
    || errorCode === 'MAX_COST_YUAN_EXCEEDED'
    ? 'QUOTA_BLOCKED'
    : errorCode === 'INVALID_DEFINITION'
      || errorCode === 'HANDLER_NOT_REGISTERED'
      || errorCode === 'BATCH_SOURCE_INVALID'
      || errorCode === 'BATCH_MAX_ITEMS_EXCEEDED'
      ? 'INVALID_DEFINITION'
      : 'LLM_CALL';
  return {
    category,
    errorCode,
    message: message || '关注股 AI 分析遇到不可恢复错误',
    occurredAt: new Date().toISOString(),
  };
}

/** 复盘持股行（用于权威 summary 汇总） */
type SummaryHoldingRow = {
  stockCode?: string | null;
  quantity?: any;
  costPrice?: any;
  marketValue?: any;
  unrealizedPnl?: any;
  pnlRatio?: any;
};
/** AI 复盘逐股遍历用的宽松持股行（来自 review_holdings 全字段，字段可选） */
type AiHoldingRow = {
  id?: number;
  stockCode?: string | null;
  stockName?: string | null;
  quantity?: any;
  costPrice?: any;
  latestPrice?: any;
  personalReviewStatus?: string | null;
  aiAnalysis?: string | null;
  aiSuggestion?: string | null;
  warningPrice?: any;
  withdrawalPrice?: any;
  [key: string]: any;
};

type DangerLevel = 'danger' | 'warning' | 'safe';

/** 归一化为 YYYY-MM-DD */
function toDateStr(d: string | Date | null | undefined): string {
  if (!d) return '';
  if (d instanceof Date) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return String(d).slice(0, 10);
}

/** 成交量格式化为可读文案（股 → 万手/手） */
function formatVolumeText(volumeShares: number | null | undefined): string {
  if (volumeShares == null || !Number.isFinite(volumeShares) || volumeShares <= 0) return '';
  if (volumeShares >= 1_000_000) return `${(volumeShares / 1_000_000).toFixed(2)}万手`;
  if (volumeShares >= 100) return `${(volumeShares / 100).toFixed(0)}手`;
  return `${volumeShares}股`;
}

/** 兼容回退：配置为空时按名称查找的旧默认模式名 */
const LEGACY_AI_REVIEW_MODE_NAME = '持仓智能分析（妙想金融）';
/** 复盘/测评共用多 Agent 模式名 */
const SHARED_STOCK_AI_MODE_NAME = '股票AI测评（多角色）';

/** 各证券类型的标准多角色智能体名称（类型不匹配时回退目标） */
const TYPE_CANONICAL_MODE_NAME: Record<'STOCK' | 'ETF' | 'CB', string> = {
  STOCK: SHARED_STOCK_AI_MODE_NAME,
  ETF: 'ETF AI测评（多角色）',
  CB: '可转债AI测评（多角色）',
};

/** AI 复盘实际使用的模式摘要（列表展示 / 历史快照） */
type UsedAiModeSummary = { id: number; modeName: string };

/** 单步 AI（总览或单股）最大尝试次数（含首次） */
const AI_STEP_MAX_ATTEMPTS = 20;

/** AI 进度快照（落在 aiReviewResult.progress） */
type AiReviewProgress = {
  phase: 'overall' | 'stock' | 'done' | 'failed';
  currentCode?: string | null;
  currentIndex?: number;
  total?: number;
  attempt?: number;
  maxAttempts?: number;
  message?: string;
};

/**
 * 渠道商持仓检查单项失败类别（结构化语义，前端不依赖 aiReason 文案推断成败）
 *   DATA_FETCH         前置取数失败（行情/股东/融资融券/战法快照）
 *   LLM_CALL           AI 调用失败（模型不可达 / 超时 / 返回失败）
 *   QUOTA_BLOCKED      被配额拦截（含开跑前预检不足，0 消耗）
 *   INVALID_DEFINITION 定义/参数错误（提示词缺失、handler 未注册、输出契约不合法等）
 */
export type ChannelHoldingFailureCategory =
  | 'DATA_FETCH'
  | 'LLM_CALL'
  | 'QUOTA_BLOCKED'
  | 'INVALID_DEFINITION';

/** 单项 AI 结果标识：成功项也显式标记，避免用「有没有 aiReason」推断成败 */
export type ChannelHoldingAiOutcome =
  | { status: 'SUCCESS' }
  | {
      status: 'FAILED';
      category: ChannelHoldingFailureCategory;
      errorCode: string | null;
      message: string;
    };

/** 关注股购入检查状态 */
export type WatchlistPurchaseCheckStatus = 'PENDING' | 'AI_RUNNING' | 'AI_DONE' | 'CONFIRMED';

/** 关注股购入检查单项 AI 结果标识（与渠道商链路共用同一 AiOutcome 构造，纯新增字段） */
export type WatchlistPurchaseAiOutcome = AiOutcome;

/** 关注股购入检查单条 */
export type WatchlistPurchaseCheckItem = {
  watchlistId: number;
  stockCode: string;
  stockName: string;
  dkStatus?: string | null;
  bollStatus?: string | null;
  price?: number | null;
  changePct?: number | null;
  dataDate?: string | null;
  aiSuggest?: WatchlistPurchaseSuggest | '' | null;
  aiReason?: string | null;
  aiAssessment?: Record<string, any> | null;
  /** 结构化 AI 结果标识（纯新增字段：SUCCESS / FAILED{category,errorCode,message}，老字段保持不变） */
  aiOutcome?: WatchlistPurchaseAiOutcome | null;
  manualDecision?: WatchlistPurchaseSuggest | '' | null;
  manualNote?: string | null;
  /** 关注股当前累计积分（用于卡片展示当前级别/积分，仅提示用） */
  watchScore?: number | null;
  /** ---------- 趋势筛选参数快照（交易日收盘后刷新） ---------- */
  /** 当日换手率(%) */
  turnoverRate?: number | null;
  /** 近 20 个交易日均换手率(%) */
  turnoverMa20?: number | null;
  /** 所属板块 */
  sectorNames?: string[];
  /** 命中的近期热门板块 */
  hotSectors?: string[];
  /** 是否趋势命中（true=进入本轮 AI 候选） */
  trendFlag?: boolean;
  /** 趋势命中原因 */
  trendReasons?: string[];
};

/** 关注股购入检查的致命错误（不可逐股跳过，需前端弹框说明） */
export type WatchlistPurchaseAiFatalError = {
  /** 失败类别：LLM_CALL=供应商/调用类，QUOTA_BLOCKED=配额类，INVALID_DEFINITION=定义类 */
  category: 'LLM_CALL' | 'QUOTA_BLOCKED' | 'INVALID_DEFINITION';
  /** 引擎细分错误码（如 LLM_PROVIDER_ERROR） */
  errorCode?: string | null;
  message: string;
  /** 发生时间（ISO），前端据此做一次性弹框去重 */
  occurredAt: string;
};

/** 关注股购入检查整体 */
export type WatchlistPurchaseCheck = {
  status: WatchlistPurchaseCheckStatus;
  updatedAt: string;
  items: WatchlistPurchaseCheckItem[];
  /** 本轮 AI 的致命错误：不可逐股跳过，需前端弹框说明；下一轮成功执行时清空 */
  aiFatalError?: WatchlistPurchaseAiFatalError | null;
  /** 已累计过积分标志：确认真人决策后置 true，避免同一复盘重复确认时重复累计（幂等） */
  scoreApplied?: boolean;
  /** 已计分的关注股 ID（逐项幂等：部分失败重试成功时只给此前未计分项补分） */
  scoredWatchlistIds?: number[];
  /** 本次确认后达标被自动退出的关注股（仅确认响应返回，不持久化） */
  exitedStocks?: Array<{ stockCode: string; stockName: string; score: number }>;
  /** 今日清零提醒（仅当天动态生成，不持久化到 review_records.watchlistPurchaseCheck）：
   *  从 cleared_holdings_history 查询今日清零且 cleared_condition_types 非空的记录，
   *  生成「xxx 已清仓转入关注，条件交易类型 yyy 已自动清空」文案供前端横幅展示 */
  todayClearedReminders?: string[];
  /** 参数预刷新摘要（读取时动态计算，不落库）：刷新 N 只关注股、命中 M 只有趋势 */
  paramSummary?: {
    /** 参数所属交易日 */
    tradeDate: string | null;
    /** 最近刷新时间（ISO） */
    refreshedAt: string | null;
    /** 关注股总数 */
    totalWatch: number;
    /** 本轮进入 AI 候选的趋势命中数 */
    trendCount: number;
  };
};

/** 渠道商持仓检查状态 */
export type ChannelHoldingCheckStatus = 'PENDING' | 'AI_RUNNING' | 'AI_DONE' | 'CONFIRMED';

/** 渠道商持仓检查单条（渠道商推荐股票，AI 建议 + 人工决策） */
export type ChannelHoldingCheckItem = {
  channelId: number;
  channelName: string;
  stockId: number;
  stockCode: string;
  stockName: string;
  buyRange?: string | null;
  stopLossRange?: string | null;
  position?: string | null;
  price?: number | null;
  changePct?: number | null;
  dataDate?: string | null;
  aiSuggest?: ChannelHoldingSuggest | '' | null;
  aiReason?: string | null;
  aiAssessment?: Record<string, any> | null;
  /** 结构化 AI 结果标识（纯新增字段，老字段 aiSuggest/aiReason/aiAssessment 保持不变） */
  aiOutcome?: ChannelHoldingAiOutcome | null;
  manualDecision?: '继续持有' | '不再持有' | '' | null;
  manualNote?: string | null;
};

/** 渠道商持仓检查整体 */
export type ChannelHoldingCheck = {
  status: ChannelHoldingCheckStatus;
  updatedAt: string;
  items: ChannelHoldingCheckItem[];
};

/**
 * 复盘服务 — CRUD + 持股数据上传 + 个人复盘 + AI复盘
 */
export class ReviewService {

  /** 进程内运行中 AI 任务标记：key = `${type}:${reviewId}`，type ∈ watchlist | channel（防并发重复启动，覆盖 DB 状态写入前的时间窗） */
  private runningAiTasks = new Set<string>();

  /**
   * 条件交易"启动中"检测 — 与 snapshot.service detectActiveConditionTypes / 前端 inferActiveTypesFromData 口径保持一致
   * 返回中文标签数组（可空数组），用于清零时的当日提醒文案与 cleared_holdings_history 记录
   */
  private detectActiveConditionTypes(p: {
    stopProfitLoss?: string | null;
    // 止盈止损扩展字段
    stopLossBasePrice?: unknown | null;
    takeProfitPrice?: unknown | null;
    isPullbackSell?: string | null;
    pullbackSellPercent?: unknown | null;
    stopLossPrice?: unknown | null;
    orderQuantity?: unknown | null;
    pullbackSellPeak?: unknown | null;
    pullbackSellCumulative?: unknown | null;
    bounceBuyLow?: unknown | null;
    bounceBuyCumulative?: unknown | null;
    gridTrading?: string | null;
    // 网格交易扩展字段
    gridBasePrice?: unknown | null;
    gridSellQty?: unknown | null;
    gridBuyQty?: unknown | null;
    gridFrozenQty?: unknown | null;
    gridPriceLowerLimit?: unknown | null;
    stockLock?: unknown | null;
    amountLock?: unknown | null;
  }): string[] {
    const types: string[] = [];
    // 止盈止损：以止损价 > 0 判定（止盈止损开关字段已废弃，每只股票必须有撤离条件）
    if (p.stopLossPrice != null && Number(p.stopLossPrice) > 0) types.push('止盈止损');
    if (p.pullbackSellPeak != null && p.pullbackSellCumulative != null) types.push('回落卖出');
    if (p.bounceBuyLow != null && p.bounceBuyCumulative != null) types.push('反弹买入');
    if (p.gridTrading && String(p.gridTrading).trim()) types.push('网格交易');
    if (
      (p.stockLock != null && Number(p.stockLock) > 0) ||
      (p.amountLock != null && Number(p.amountLock) > 0)
    ) types.push('锁定');
    return types;
  }

  /**
   * 解析复盘 智能体（按证券类型）：
   * - STOCK：stock_ai_mode_id（共用）→ review_ai_mode_id →「股票AI测评（多角色）」→ 旧「持仓智能分析」
   * - ETF：etf_ai_mode_id → 回退股票链
   * - CB：cb_ai_mode_id → 回退股票链
   */
  /** 对外暴露复盘事件筛选所需的智能体/模型配置（STOCK 复盘模式 + 默认模型） */
  async resolveReviewAiConfig(): Promise<{ modeId: number; modelId: number }> {
    const mode = await this.resolveAiReviewModeByType('STOCK', { requireEnabled: true });
    if (!mode) throw new Error('未配置复盘智能体，请先在常用设置中选择启用中的智能体');
    const model = await aiModelService.getDefaultEnabled();
    if (!model) throw new Error('未配置可用的AI模型，请先在AI模型页配置');
    return { modeId: Number(mode.id), modelId: Number(model.id) };
  }

  private async resolveAiReviewModeByType(
    type: 'STOCK' | 'ETF' | 'CB' = 'STOCK',
    options?: { requireEnabled?: boolean },
  ): Promise<(UsedAiModeSummary & { enabled?: boolean }) | null> {
    const requireEnabled = options?.requireEnabled !== false;
    const db = getDb();

    const tryConfigKey = async (configKey: string, errorHint: string) => {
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
        throw new Error(`${errorHint}「${mode.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
      }
      return mode;
    };

    // 类型专属配置（ETF/可转债），未配置时回退股票链
    if (type === 'ETF') {
      const etfMode = await tryConfigKey(ETF_AI_MODE_CONFIG_KEY, 'ETF复盘智能体');
      if (etfMode) return await this.alignModeSecurityType(etfMode, 'ETF');
    }
    if (type === 'CB') {
      const cbMode = await tryConfigKey(CB_AI_MODE_CONFIG_KEY, '可转债复盘智能体');
      if (cbMode) return await this.alignModeSecurityType(cbMode, 'CB');
    }

    // 股票链：stock_ai_mode_id → review_ai_mode_id → 名称回退
    const shared = await tryConfigKey(STOCK_AI_MODE_CONFIG_KEY, '复盘智能体');
    if (shared) return await this.alignModeSecurityType(shared, 'STOCK');
    const reviewCfg = await tryConfigKey(REVIEW_AI_MODE_CONFIG_KEY, '复盘智能体');
    if (reviewCfg) return await this.alignModeSecurityType(reviewCfg, 'STOCK');

    for (const modeName of [SHARED_STOCK_AI_MODE_NAME, LEGACY_AI_REVIEW_MODE_NAME]) {
      const [legacy] = await db
        .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
        .from(aiModes)
        .where(and(eq(aiModes.modeName, modeName), isNull(aiModes.deletedAt)))
        .limit(1);
      if (!legacy) continue;
      if (requireEnabled && !legacy.enabled) {
        throw new Error(`复盘智能体「${legacy.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
      }
      return await this.alignModeSecurityType(legacy, 'STOCK');
    }
    return null;
  }

  /**
   * 智能体类型校验：能识别出类型且与标的类型不一致时告警，并回退到该类型的标准智能体。
   * 为什么回退而不报错：历史配置可能误选（如股票复盘选了可转债智能体），直接失败会阻断复盘；
   * 找不到可用的同类型智能体时保留原配置继续，只记 warn，避免配置问题升级为业务不可用。
   */
  private async alignModeSecurityType<T extends { id: number; modeName: string; enabled?: boolean }>(
    mode: T | null,
    type: 'STOCK' | 'ETF' | 'CB',
  ): Promise<T | null> {
    if (!mode) return null;
    const actual = inferAiModeSecurityType(mode.modeName);
    if (!actual || actual === type) return mode;
    logger.warn(
      `[复盘] 智能体类型不匹配：标的类型=${type}，配置智能体=「${mode.modeName}」（${actual}），尝试回退`,
    );
    const [fallback] = await getDb()
      .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
      .from(aiModes)
      .where(and(eq(aiModes.modeName, TYPE_CANONICAL_MODE_NAME[type]), isNull(aiModes.deletedAt)))
      .limit(1);
    if (fallback && fallback.enabled !== false) {
      logger.warn(`[复盘] 已回退为「${fallback.modeName}」`);
      return fallback as unknown as T;
    }
    logger.warn(`[复盘] 未找到启用中的同类型智能体，继续使用「${mode.modeName}」，请在常用设置中修正`);
    return mode;
  }

  /**
   * 为复盘列表/详情补齐 usedAiMode / usedAiModes：仅使用 aiReviewResult 内历史快照
   * 无快照则返回 null（不回退到当前常用设置，避免列表显示「当前配置」而非「当时使用」）
   */
  /** 解析 json_extract 得到的值：mysql2 对 json_extract 已直接返回解析后的对象/数组/标量，故非字符串直接返回；字符串则尝试 JSON.parse 兜底 */
  private parseJsonPath(v: any): any {
    if (v == null || v === '') return undefined;
    if (typeof v === 'string') {
      const s = v.trim();
      if (s === '' || s.toLowerCase() === 'null') return undefined;
      try { return JSON.parse(s); } catch { return v; }
    }
    return v;
  }

  private async attachUsedAiMode<T extends { aiReviewResult?: any }>(
    rows: T[],
  ): Promise<(T & { usedAiMode: UsedAiModeSummary | null; usedAiModes?: Array<{ type: 'STOCK' | 'ETF' | 'CB'; id: number; modeName: string }> })[]> {
    return rows.map((r) => {
      const fromResult = r.aiReviewResult?.usedAiMode;
      const usedAiMode =
        fromResult?.id && fromResult?.modeName
          ? { id: fromResult.id, modeName: fromResult.modeName }
          : null;
      const usedAiModes = Array.isArray(r.aiReviewResult?.usedAiModes)
        ? r.aiReviewResult.usedAiModes
        : undefined;
      return { ...r, usedAiMode, ...(usedAiModes ? { usedAiModes } : {}) };
    });
  }

  /** 校验持股明细是否属于当前用户 */
  private async verifyHoldingOwnership(userId: number, holdingId: number): Promise<boolean> {
    const db = getDb();
    const result = await db
      .select({ id: reviewHoldings.id })
      .from(reviewHoldings)
      .innerJoin(reviewRecords, eq(reviewHoldings.reviewId, reviewRecords.id))
      .where(and(eq(reviewHoldings.id, holdingId), eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)))
      .limit(1);
    return result.length > 0;
  }

  /**
   * 查询复盘记录列表
   */
  async getReviewList(userId: number, params: {
    page?: number;
    pageSize?: number;
    status?: string;
  }) {
    const db = getDb();
    const page = params.page || 1;
    const pageSize = params.pageSize || 10;
    const offset = (page - 1) * pageSize;

    const conditions = [eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)];

    if (params.status) {
      conditions.push(eq(reviewRecords.status, params.status as any));
    }

    const where = and(...conditions);
    const totalResult = await db.select({ total: count() }).from(reviewRecords).where(where);
    const total = totalResult[0]?.total || 0;

    // 列表只需：展示字段 + ai_review_result 的三个小子串（usedAiMode/usedAiModes/progress），
    // 避免 SELECT * 把 ai_review_result/channel_holding_check/holding_data 等超大 JSON 全行拉出，
    // 否则 ORDER BY filesort 会因行过宽触发 ER_OUT_OF_SORTMEMORY（服务器内部错误 5000）。
    const list = await db
      .select({
        uuid: reviewRecords.uuid,
        id: reviewRecords.id,
        title: reviewRecords.title,
        overallFeeling: reviewRecords.overallFeeling,
        positionPercent: reviewRecords.positionPercent,
        status: reviewRecords.status,
        reviewTime: reviewRecords.reviewTime,
        createdAt: reviewRecords.createdAt,
        updatedAt: reviewRecords.updatedAt,
        // json_extract 返回 JSON 文本（对象/数组）；三者均为对象/数组，故不需 json_unquote
        usedAiModeJson: sql<string>`json_extract(${reviewRecords.aiReviewResult}, '$.usedAiMode')`,
        usedAiModesJson: sql<string>`json_extract(${reviewRecords.aiReviewResult}, '$.usedAiModes')`,
        progressJson: sql<string>`json_extract(${reviewRecords.aiReviewResult}, '$.progress')`,
      })
      .from(reviewRecords)
      .where(where)
      .orderBy(desc(reviewRecords.reviewTime), desc(reviewRecords.createdAt))
      .limit(pageSize)
      .offset(offset);

    // 列表组包：只暴露列表展示字段 + usedAiMode/usedAiModes/进度（前端进度条依赖 aiReviewResult.progress）
    const listOut = list.map((r) => {
      const usedAiModes = this.parseJsonPath(r.usedAiModesJson);
      const usedAiMode = this.parseJsonPath(r.usedAiModeJson);
      return {
        uuid: r.uuid,
        id: r.id,
        title: r.title,
        overallFeeling: r.overallFeeling,
        positionPercent: r.positionPercent,
        status: r.status,
        reviewTime: r.reviewTime,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        usedAiMode: usedAiMode && usedAiMode.id && usedAiMode.modeName ? usedAiMode : null,
        usedAiModes: Array.isArray(usedAiModes) ? usedAiModes : undefined,
        aiReviewResult: { progress: this.parseJsonPath(r.progressJson) ?? null },
      };
    });
    return { list: listOut, total, page, pageSize };
  }

  /**
   * 获取复盘详情（包含持股明细）
   */
  async getReviewById(userId: number, id: number) {
    const db = getDb();
    const result = await db
      .select()
      .from(reviewRecords)
      .where(and(eq(reviewRecords.id, id), eq(reviewRecords.userId, userId), isNull(reviewRecords.deletedAt)))
      .limit(1);

    const review = result[0];
    if (!review) return null;

    // 持股明细 LEFT JOIN stock_pool 回补股票来源 + 渠道商 3 字段
    // 说明：review_holdings 新增 4 字段前的老数据，以及已保存后的覆盖优先级，
    // 通过 COALESCE(review_holdings.xxx, stock_pool.xxx) 统一表达：review_holdings 存在即用，否则退到 stock_pool。
    const holdingRows = await db
      .select({
        // review_holdings 全量字段（直接引用，避免新字段被遗漏）
        uuid: reviewHoldings.uuid,
        id: reviewHoldings.id,
        reviewId: reviewHoldings.reviewId,
        stockCode: reviewHoldings.stockCode,
        stockName: reviewHoldings.stockName,
        quantity: reviewHoldings.quantity,
        costPrice: reviewHoldings.costPrice,
        latestPrice: reviewHoldings.latestPrice,
        marketValue: reviewHoldings.marketValue,
        unrealizedPnl: reviewHoldings.unrealizedPnl,
        pnlRatio: reviewHoldings.pnlRatio,
        aiAnalysis: reviewHoldings.aiAnalysis,
        aiSuggestion: reviewHoldings.aiSuggestion,
        personalNote: reviewHoldings.personalNote,
        personalReviewStatus: reviewHoldings.personalReviewStatus,
        trendType: reviewHoldings.trendType,
        trendDays: reviewHoldings.trendDays,
        gridTier: reviewHoldings.gridTier,
        warningPrice: reviewHoldings.warningPrice,
        withdrawalPrice: reviewHoldings.withdrawalPrice,
        dkStatus: reviewHoldings.dkStatus,
        bollStatus: reviewHoldings.bollStatus,
        skdjStatus: reviewHoldings.skdjStatus,
        macdStatus: reviewHoldings.macdStatus,
        volumeStatus: reviewHoldings.volumeStatus,
        createdAt: reviewHoldings.createdAt,
        updatedAt: reviewHoldings.updatedAt,
        // 股票来源 + 渠道商参考：优先 review_holdings（本次复盘快照/用户保存值），回退 stock_pool（用户在股池配置的最新值）
        stockSource: sql<string>`COALESCE(${reviewHoldings.stockSource}, ${stockPool.stockSource})`.as('stockSource'),
        channelBuyRange: sql<string>`COALESCE(${reviewHoldings.channelBuyRange}, ${stockPool.channelBuyRange})`.as('channelBuyRange'),
        channelStopLossRange: sql<string>`COALESCE(${reviewHoldings.channelStopLossRange}, ${stockPool.channelStopLossRange})`.as('channelStopLossRange'),
        channelPosition: sql<string>`COALESCE(${reviewHoldings.channelPosition}, ${stockPool.channelPosition})`.as('channelPosition'),
      })
      .from(reviewHoldings)
      .leftJoin(
        stockPool,
        and(
          eq(reviewHoldings.stockCode, stockPool.stockCode),
          eq(stockPool.userId, userId),
          isNull(stockPool.deletedAt),
        ),
      )
      .where(eq(reviewHoldings.reviewId, id))
      .orderBy(reviewHoldings.stockCode);

    // SELECT 直接用 reviewHoldings.* 字段时 Drizzle 会把别名后的 stockSource 也带上；
    // 但因为同名列会发生覆盖（取决于 MySQL 返回列顺序），这里把 4 个"合并后字段"显式写回每条记录（不依赖列顺序）。
    const holdings = holdingRows.map(r => {
      const row: Record<string, any> = { ...r };
      if ((r as any).stockSource !== undefined) row.stockSource = (r as any).stockSource;
      if ((r as any).channelBuyRange !== undefined) row.channelBuyRange = (r as any).channelBuyRange;
      if ((r as any).channelStopLossRange !== undefined) row.channelStopLossRange = (r as any).channelStopLossRange;
      if ((r as any).channelPosition !== undefined) row.channelPosition = (r as any).channelPosition;
      return row;
    });

    // 补充每股持有天数（基于当前 ACTIVE 轮次 open_date），供前端「需更新止损价」推荐卡片按持股时间优先
    await this.attachHoldingDays(userId, holdings);

    const [withMode] = await this.attachUsedAiMode([{ ...review, holdings }]);

    // 自愈：历史 summary 财务/风险统计为 0 时，从 review_holdings + stock_pool 权威重算并回写
    const healed = await this.healAiReviewSummaryIfNeeded(userId, id, withMode, holdings);
    return healed;
  }

  /**
   * 为复盘持仓行补充持有天数（holdingDays）
   * 数据源：trading_rounds 当前 ACTIVE 轮次的 open_date，按「持有最久」口径取最早开仓日期
   * 无 ACTIVE 轮（历史老数据）的股票 holdingDays = null，前端按 0 处理，不参与「持股时间长」加分
   */
  private async attachHoldingDays(userId: number, holdings: Array<Record<string, any>>) {
    if (!holdings || holdings.length === 0) return;
    const stockCodes = Array.from(
      new Set(holdings.map((h) => h?.stockCode).filter((c): c is string => !!c)),
    );
    if (stockCodes.length === 0) return;

    const db = getDb();
    const rows = await db
      .select({ stockCode: tradingRounds.stockCode, openDate: tradingRounds.openDate })
      .from(tradingRounds)
      .where(
        and(
          eq(tradingRounds.userId, userId),
          eq(tradingRounds.status, 'ACTIVE'),
          inArray(tradingRounds.stockCode, stockCodes),
          isNull(tradingRounds.deletedAt),
        ),
      );

    // 同一股票多条 ACTIVE 记录时取最早 open_date（= 持有最久口径）
    const openDateMap = new Map<string, Date>();
    for (const r of rows) {
      const t = r.openDate instanceof Date ? r.openDate : new Date(r.openDate);
      if (!openDateMap.has(r.stockCode) || t.getTime() < openDateMap.get(r.stockCode)!.getTime()) {
        openDateMap.set(r.stockCode, t);
      }
    }

    const now = Date.now();
    const DAY_MS = 86400000;
    for (const h of holdings) {
      const open = h?.stockCode ? openDateMap.get(h.stockCode) : undefined;
      h.holdingDays = open ? Math.floor((now - open.getTime()) / DAY_MS) : null;
    }
  }

  /**
   * 查询某只股票的上一条复盘记录（排除当前复盘）
   */
  async getPreviousHoldingReview(userId: number, stockCode: string, excludeReviewId: number) {
    const db = getDb();
    const result = await db
      .select({
        stockName: reviewHoldings.stockName,
        stockCode: reviewHoldings.stockCode,
        note: reviewHoldings.personalNote,
        reviewTitle: reviewRecords.title,
        reviewTime: reviewRecords.reviewTime,
      })
      .from(reviewHoldings)
      .innerJoin(reviewRecords, eq(reviewHoldings.reviewId, reviewRecords.id))
      .where(
        and(
          eq(reviewRecords.userId, userId),
          eq(reviewHoldings.stockCode, stockCode),
          ne(reviewHoldings.reviewId, excludeReviewId),
          isNotNull(reviewHoldings.personalNote),
          ne(reviewHoldings.personalNote, ''),
          isNull(reviewRecords.deletedAt),
        )
      )
      .orderBy(desc(reviewRecords.reviewTime))
      .limit(1);

    return result[0] || null;
  }

  /**
   * 查询某只股票的全部历史复盘记录列表（排除当前复盘，按复盘时间倒序）
   * 供个人复盘页「上一条记录」的时间下拉切换使用
   */
  async getPreviousHoldingReviewList(userId: number, stockCode: string, excludeReviewId: number) {
    const db = getDb();
    const result = await db
      .select({
        reviewId: reviewHoldings.reviewId,
        stockName: reviewHoldings.stockName,
        stockCode: reviewHoldings.stockCode,
        note: reviewHoldings.personalNote,
        reviewTitle: reviewRecords.title,
        reviewTime: reviewRecords.reviewTime,
      })
      .from(reviewHoldings)
      .innerJoin(reviewRecords, eq(reviewHoldings.reviewId, reviewRecords.id))
      .where(
        and(
          eq(reviewRecords.userId, userId),
          eq(reviewHoldings.stockCode, stockCode),
          ne(reviewHoldings.reviewId, excludeReviewId),
          isNotNull(reviewHoldings.personalNote),
          ne(reviewHoldings.personalNote, ''),
          isNull(reviewRecords.deletedAt),
        )
      )
      .orderBy(desc(reviewRecords.reviewTime));

    return result;
  }

  /**
   * 创建复盘记录
   * 通过 batchId 从 holding_snapshots 读取快照数据，写入 review_holdings
   */
  async createReview(userId: number, data: CreateReviewDto) {
    const db = getDb();
    const reviewTime = data.reviewTime ? new Date(data.reviewTime) : new Date();

    // 校验 batchId 是否有效
    if (!data.batchId) {
      throw new Error('batchId 不能为空，请先上传快照');
    }
    const snapshots = await db
      .select()
      .from(holdingSnapshots)
      .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.batchId, data.batchId)));
    if (!snapshots.length) {
      throw new Error(`快照批次 ${data.batchId} 不存在，请重新上传`);
    }

    // 从 holding_snapshots 读取数据写入 review_holdings（只取 quantity > 0 的真实持仓）
    // 现价再次以腾讯日K收盘价为准（防止旧快照仍是文本价），并重算市值/盈亏
    const validSnapshots = snapshots.filter(s => Number(s.quantity) > 0);
    const tradeDateHint = toDateStr(reviewTime)
      || toDateStr(validSnapshots[0]?.snapshotDate as any);

    // ★ 取价前置：必须在插入复盘主表之前完成，缺失时抛 4093 由前端确认，
    //   避免留下「有复盘记录但没有持股明细」的空复盘。
    const confirmedNewListing = new Set(
      (data.newListingCodes || []).map(c => String(c).trim()).filter(Boolean),
    );
    const quoteMap = new Map<string, number>();
    const missingQuotes: MissingQuoteItem[] = [];
    for (const snap of validSnapshots) {
      const code = String(snap.stockCode || '').trim();
      if (!code) continue;
      if (confirmedNewListing.has(code)) {
        // 已确认新股/新债：不请求 K 线，按快照价（上传时已按确认价落库）计入
        const snapPrice = Number(snap.latestPrice) || 0;
        const securityType = classifySecurityType(code, snap.stockName);
        const fallbackPrice = snapPrice > 0
          ? snapPrice
          : (securityType === 'CB' ? 100 : Number(snap.costPrice) || 0);
        quoteMap.set(code, fallbackPrice);
        continue;
      }
      const closeRes = await dataFetch.kline.getClose(code, tradeDateHint);
      const closeQuote = closeRes.success ? closeRes.data : null;
      if (!closeQuote) {
        missingQuotes.push({
          stockCode: code,
          stockName: String(snap.stockName || ''),
          securityType: classifySecurityType(code, snap.stockName),
          quantity: Number(snap.quantity) || 0,
          latestPrice: Number(snap.latestPrice) || 0,
          costPrice: Number(snap.costPrice) || 0,
        });
        continue;
      }
      quoteMap.set(code, closeQuote.close);
    }
    if (missingQuotes.length) {
      throw new MissingQuoteError(tradeDateHint || '复盘日', missingQuotes);
    }

    const insertData: Record<string, any> = {
      uuid: generateUuid(),
      userId,
      title: data.title,
      batchId: data.batchId,
      reviewTime: reviewTime,
      content: data.content || null,
      note: data.note || null,
      overallFeeling: data.overallFeeling || null,
      positionPercent: data.positionPercent || null,
      status: 'PENDING',
    };

    const result = await db
      .insert(reviewRecords)
      .values(insertData as any)
      .$returningId();

    const reviewId = result[0]?.id;
    logger.info(`复盘记录已创建: id=${reviewId}, title=${data.title}, batchId=${data.batchId}`);

    // 一次性预取 stock_pool 中本批股票的 股票来源 + 渠道商 3 字段
    // 创建复盘时以"快照固化"方式写入 review_holdings，避免后续完全依赖前端兜底
    const validCodes = validSnapshots.map(s => String(s.stockCode || '').trim()).filter(Boolean);
    let stockSourceMap = new Map<string, { stockSource?: string | null; channelBuyRange?: string | null; channelStopLossRange?: string | null; channelPosition?: string | null; stopLossPrice?: unknown; }>();
    if (validCodes.length) {
      const poolSrcRows = await db
        .select({
          stockCode: stockPool.stockCode,
          stockSource: stockPool.stockSource,
          channelBuyRange: stockPool.channelBuyRange,
          channelStopLossRange: stockPool.channelStopLossRange,
          channelPosition: stockPool.channelPosition,
          // 止损价用于“跌破止损价自动转入关注并打标”
          stopLossPrice: stockPool.stopLossPrice,
        })
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          inArray(stockPool.stockCode, validCodes),
          isNull(stockPool.deletedAt),
        ));
      poolSrcRows.forEach(r => {
        if (r.stockCode) stockSourceMap.set(r.stockCode, r);
      });
    }

    // 本次创建复盘检测到的跌破止损价股票（循环内收集，循环后统一转入关注并打标）
    const stopLossBreaks: Array<{
      stockCode: string;
      stockName: string;
      latestPrice: number;
      stopLossPrice: number;
    }> = [];

    for (const snap of validSnapshots) {
      const qty = Number(snap.quantity) || 0;
      const costPrice = Number(snap.costPrice) || 0;
      const latestPrice = quoteMap.get(String(snap.stockCode || '').trim()) ?? 0;
      // 跌破止损价检测：现价低于股池止损价时，记录待转入关注并打标（best-effort，不阻断复盘创建）
      const poolRow = stockSourceMap.get(snap.stockCode);
      const stopLossPrice = Number(poolRow?.stopLossPrice) || 0;
      if (stopLossPrice > 0 && Number(latestPrice) < stopLossPrice) {
        stopLossBreaks.push({
          stockCode: snap.stockCode,
          stockName: snap.stockName,
          latestPrice: Number(latestPrice),
          stopLossPrice,
        });
      }
      const marketValue = Math.round(qty * latestPrice * 100) / 100;
      // 优先用快照已摊入的 totalCost，否则退回 成本×数量
      const totalCost = Number(snap.totalCost) > 0
        ? Number(snap.totalCost)
        : Math.round(qty * costPrice * 100) / 100;
      const unrealizedPnl = Math.round((marketValue - totalCost) * 100) / 100;
      const pnlRatio = totalCost > 0
        ? Math.round(((marketValue - totalCost) / totalCost) * 10000) / 100
        : 0;

      const src = stockSourceMap.get(snap.stockCode);
      await db.insert(reviewHoldings).values({
        uuid: generateUuid(),
        reviewId,
        stockCode: snap.stockCode,
        stockName: snap.stockName,
        quantity: snap.quantity,
        costPrice: snap.costPrice,
        latestPrice: latestPrice.toString(),
        marketValue: marketValue.toString(),
        unrealizedPnl: unrealizedPnl.toString(),
        pnlRatio: pnlRatio.toString(),
        // 复制上传时的股价趋势快照
        trendType: snap.trendType,
        trendDays: snap.trendDays,
        // 股票来源 + 渠道商参考字段：创建复盘时从 stock_pool 固化（与 trendType 语义一致）
        stockSource: src?.stockSource || null,
        channelBuyRange: src?.channelBuyRange || null,
        channelStopLossRange: src?.channelStopLossRange || null,
        channelPosition: src?.channelPosition || null,
        // 股票指标字段不再随快照复制：新复盘指标默认空，由用户在个人复盘中填写（续填时从 review_holdings 恢复）
      } as any);
    }

    logger.info(`复盘持股明细已写入: reviewId=${reviewId}, 共 ${validSnapshots.length} 条`);

    // 跌破止损价的仍持仓股票：自动转入关注列表并打「止损破位」标识，
    // 供环节3「止损破位 · 38战法跟踪」每次复盘做38战法复盘并在趋势向上时提醒。
    // best-effort：任一只失败只记日志，不阻断复盘创建主流程。
    if (stopLossBreaks.length) {
      const breakTradeDate = tradeDateHint || toDateStr(reviewTime) || '';
      for (const b of stopLossBreaks) {
        try {
          await watchlistService.upsertStopLossBreak({
            stockCode: b.stockCode,
            stockName: b.stockName,
            note: `${breakTradeDate} 复盘检测：现价 ${b.latestPrice} 跌破止损价 ${b.stopLossPrice}`,
          }, userId);
        } catch (error: any) {
          logger.warn(
            `跌破止损价转入关注失败(不阻断): reviewId=${reviewId}, ${b.stockCode}, error=${error?.message || error}`
          );
        }
      }
      logger.info(`复盘检测到 ${stopLossBreaks.length} 只跌破止损价，已转入关注并打标: reviewId=${reviewId}`);
    }

    // 持仓清零（quantity=0）的股票：
    //   1) 若 stock_pool 仍有启动中条件交易 → 写入 cleared_holdings_history(含cleared_condition_types + condition_backup)
    //        并清空 stock_pool 中的条件交易残留字段，避免策略误判；
    //   2) 自动转入关注列表（watchlist /investment/stocks），source=REVIEW；
    //   3) 失败不阻断复盘创建主流程
    // 当日提醒文案改由 getWatchlistPurchaseCheck 从 cleared_holdings_history 动态生成，确保仅当天显示
    const zeroQtySnapshots = snapshots.filter(s => !(Number(s.quantity) > 0));
    if (zeroQtySnapshots.length) {
      const db = getDb();
      const tradeDateStr = toDateStr(reviewTime);
      const zeroCodes = zeroQtySnapshots.map(s => s.stockCode);
      // 预取 stock_pool 条件交易字段（清零前值）
      const poolItems = await db
        .select({
          stockCode: stockPool.stockCode,
          stockName: stockPool.stockName,
          stockSource: stockPool.stockSource,
          quantity: stockPool.quantity,
          costPrice: stockPool.costPrice,
          latestPrice: stockPool.latestPrice,
          marketValue: stockPool.marketValue,
          unrealizedPnl: stockPool.unrealizedPnl,
          pnlRatio: stockPool.pnlRatio,
          highestProfit: stockPool.highestProfit,
          currentDrawdown: stockPool.currentDrawdown,
          version: stockPool.version,
          stopProfitLoss: stockPool.stopProfitLoss,
          // 止盈止损扩展字段
          stopLossBasePrice: stockPool.stopLossBasePrice,
          takeProfitPrice: stockPool.takeProfitPrice,
          isPullbackSell: stockPool.isPullbackSell,
          pullbackSellPercent: stockPool.pullbackSellPercent,
          stopLossPrice: stockPool.stopLossPrice,
          orderQuantity: stockPool.orderQuantity,
          pullbackSellPeak: stockPool.pullbackSellPeak,
          pullbackSellCumulative: stockPool.pullbackSellCumulative,
          bounceBuyLow: stockPool.bounceBuyLow,
          bounceBuyCumulative: stockPool.bounceBuyCumulative,
          gridTrading: stockPool.gridTrading,
          // 网格交易扩展字段
          gridBasePrice: stockPool.gridBasePrice,
          gridSellQty: stockPool.gridSellQty,
          gridBuyQty: stockPool.gridBuyQty,
          gridFrozenQty: stockPool.gridFrozenQty,
          gridPriceLowerLimit: stockPool.gridPriceLowerLimit,
          stockLock: stockPool.stockLock,
          amountLock: stockPool.amountLock,
        })
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          inArray(stockPool.stockCode, zeroCodes),
          isNull(stockPool.deletedAt),
        ));
      const poolMap = new Map(poolItems.map(p => [p.stockCode, p]));
      // 需要清条件交易字段的股票代码集（启动中类型非空的那些）
      const codesNeedClearConditions: string[] = [];

      for (const snap of zeroQtySnapshots) {
        const pool = poolMap.get(snap.stockCode);
        const clearedTypes = pool
          ? this.detectActiveConditionTypes({
              stopProfitLoss: pool.stopProfitLoss,
              stopLossBasePrice: pool.stopLossBasePrice,
              takeProfitPrice: pool.takeProfitPrice,
              isPullbackSell: pool.isPullbackSell,
              pullbackSellPercent: pool.pullbackSellPercent,
              stopLossPrice: pool.stopLossPrice,
              orderQuantity: pool.orderQuantity,
              pullbackSellPeak: pool.pullbackSellPeak,
              pullbackSellCumulative: pool.pullbackSellCumulative,
              bounceBuyLow: pool.bounceBuyLow,
              bounceBuyCumulative: pool.bounceBuyCumulative,
              gridTrading: pool.gridTrading,
              gridBasePrice: pool.gridBasePrice,
              gridSellQty: pool.gridSellQty,
              gridBuyQty: pool.gridBuyQty,
              gridFrozenQty: pool.gridFrozenQty,
              gridPriceLowerLimit: pool.gridPriceLowerLimit,
              stockLock: pool.stockLock,
              amountLock: pool.amountLock,
            })
          : [];
        const conditionBackup = pool
          ? {
              stopProfitLoss: pool.stopProfitLoss ?? null,
              // 止盈止损扩展字段备份
              stopLossBasePrice: pool.stopLossBasePrice ?? null,
              takeProfitPrice: pool.takeProfitPrice ?? null,
              isPullbackSell: pool.isPullbackSell ?? null,
              pullbackSellPercent: pool.pullbackSellPercent ?? null,
              stopLossPrice: pool.stopLossPrice ?? null,
              orderQuantity: pool.orderQuantity ?? null,
              pullbackSellPeak: pool.pullbackSellPeak ?? null,
              pullbackSellCumulative: pool.pullbackSellCumulative ?? null,
              bounceBuyLow: pool.bounceBuyLow ?? null,
              bounceBuyCumulative: pool.bounceBuyCumulative ?? null,
              gridTrading: pool.gridTrading ?? null,
              // 网格交易扩展字段备份
              gridBasePrice: pool.gridBasePrice ?? null,
              gridSellQty: pool.gridSellQty ?? null,
              gridBuyQty: pool.gridBuyQty ?? null,
              gridFrozenQty: pool.gridFrozenQty ?? null,
              gridPriceLowerLimit: pool.gridPriceLowerLimit ?? null,
              stockLock: pool.stockLock ?? null,
              amountLock: pool.amountLock ?? null,
            }
          : null;

        try {
          // 1) 写 cleared_holdings_history（含清零条件类型 + 原值备份 JSON）；即使 snapshot 场景已写过也再补 REVIEW 维度一条，便于回溯来源
          if (pool) {
            const totalCost =
              pool.quantity && pool.costPrice
                ? Math.round(Number(pool.quantity) * Number(pool.costPrice) * 100) / 100
                : null;
            await db.insert(clearedHoldingsHistory).values({
              uuid: generateUuid(),
              userId,
              stockCode: pool.stockCode,
              stockName: pool.stockName || snap.stockName,
              stockSource: pool.stockSource || null,
              quantity: pool.quantity ?? snap.quantity ?? 0,
              costPrice: pool.costPrice?.toString() ?? snap.costPrice?.toString() ?? null,
              latestPrice: pool.latestPrice?.toString() ?? null,
              marketValue: pool.marketValue?.toString() ?? null,
              totalCost: totalCost != null ? totalCost.toString() : null,
              unrealizedPnl: pool.unrealizedPnl?.toString() ?? null,
              pnlRatio: pool.pnlRatio?.toString() ?? null,
              highestProfit: pool.highestProfit?.toString() ?? null,
              currentDrawdown: pool.currentDrawdown?.toString() ?? null,
              roundNumber: pool.version ?? null,
              closeDate: reviewTime,
              batchId: data.batchId,
              // cleared_holdings_history 暂无 reviewId 列，通过 reason='REVIEW_ZERO_QTY' + batchId 关联复盘来源
              reason: 'REVIEW_ZERO_QTY',
              clearedConditionTypes: clearedTypes.length ? JSON.stringify(clearedTypes) : null,
              conditionBackup: conditionBackup ? JSON.stringify(conditionBackup) : null,
            } as any);
            if (clearedTypes.length) {
              codesNeedClearConditions.push(pool.stockCode);
              logger.info(
                `[复盘清零自动清理条件交易] userId=${userId} reviewId=${reviewId} ` +
                `${pool.stockCode} ${pool.stockName} clearedTypes=[${clearedTypes.join(',')}]`
              );
            }
          }
        } catch (error: any) {
          logger.warn(
            `复盘清零写入 cleared_holdings_history 失败(不阻断): ` +
            `reviewId=${reviewId}, ${snap.stockCode}, error=${error.message}`
          );
        }

        try {
          // 2) 转入关注列表（幂等：createIfAbsent 内部处理 HOLDING/EXITED → WATCHING）
          await watchlistService.createIfAbsent({
            stockCode: snap.stockCode,
            stockName: snap.stockName,
            source: 'REVIEW',
            note: `${tradeDateStr} 复盘持仓清零自动转入`,
          }, userId);
        } catch (error: any) {
          logger.error(`清零持仓转入关注失败(不阻断): reviewId=${reviewId}, ${snap.stockCode}, error=${error.message}`);
          if (error?.stack) logger.error(`ReviewService zeroQtySnapshots createIfAbsent stack:\n${error.stack}`);
        }
      }

      // 3) 批量清空 stock_pool 条件交易残留字段（只处理仍有启动中条件的股票，避免无意义 UPDATE）
      if (codesNeedClearConditions.length) {
        try {
          await db
            .update(stockPool)
            .set({
              // 条件交易字段清零
              stopProfitLoss: null,
              // 止盈止损扩展字段清零
              stopLossBasePrice: null,
              takeProfitPrice: null,
              isPullbackSell: null,
              pullbackSellPercent: null,
              stopLossPrice: null,
              orderQuantity: null,
              pullbackSellPeak: null,
              pullbackSellCumulative: null,
              bounceBuyLow: null,
              bounceBuyCumulative: null,
              gridTrading: '',
              // 网格交易扩展字段清零
              gridBasePrice: null,
              gridSellQty: null,
              gridBuyQty: null,
              gridFrozenQty: null,
              gridPriceLowerLimit: null,
              gridFreezePoints: null,
              // 锁定字段也一并清理（与 snapshot.service 口径一致）
              stockLock: null,
              amountLock: null,
              remark: null,
              updatedAt: new Date(),
            })
            .where(and(
              eq(stockPool.userId, userId),
              inArray(stockPool.stockCode, codesNeedClearConditions),
              isNull(stockPool.deletedAt),
            ));
          logger.info(
            `复盘清零已清空 stock_pool 条件交易字段: reviewId=${reviewId}, ` +
            `codes=[${codesNeedClearConditions.join(',')}]`
          );
        } catch (error: any) {
          logger.warn(
            `复盘清零清空条件交易字段失败(不阻断): reviewId=${reviewId}, error=${error.message}`
          );
        }
      }

      logger.info(
        `清零持仓已转入关注列表: reviewId=${reviewId}, 共 ${zeroQtySnapshots.length} 条；` +
        `其中 ${codesNeedClearConditions.length} 条已清条件交易字段`
      );
    }

    // 异步执行 AI 复盘：先落一条"总览进行中"初始进度让接口立即返回，
    // 前端在个人复盘页轮询 aiReviewResult.progress 展示实时进度
    await this.persistAiReviewResult(userId, reviewId, {
      summary: null,
      overallAnalysis: null,
      suggestions: [],
      stocks: [],
      usedAiMode: null,
      usedAiModes: [],
      progress: {
        phase: 'overall',
        currentCode: null,
        currentIndex: 0,
        total: validSnapshots.length,
        attempt: 0,
        maxAttempts: AI_STEP_MAX_ATTEMPTS,
        message: '正在进行 AI 总览复盘…',
      },
    });
    // fire-and-forget：runAiAnalysis 内部失败会落库 phase='failed' 供前端重试，这里仅记日志
    this.runAiAnalysis(userId, reviewId).catch((error: any) => {
      logger.warn(`创建复盘后AI分析失败(后台): reviewId=${reviewId}, error=${error.message}`);
    });
    // 创建复盘时后端一次性跑完 5 类复盘：总览+个人（上方 runAiAnalysis）+ 板块/关注股/渠道商（本编排）
    // 板块评分带持仓代码+复盘日期：与个人复盘页面板请求同口径，创建时即补齐持仓板块并按复盘日期落库，进环节2读库秒回
    this.runCreationReviewBatch(
      userId,
      reviewId,
      validCodes.length ? validCodes : undefined,
      tradeDateHint || undefined,
    ).catch((error: any) => {
      logger.warn(`创建复盘-批量复盘编排失败(后台): reviewId=${reviewId}, error=${error.message}`);
    });

    const detail = await this.getReviewById(userId, reviewId);
    // conditionOrderReminders 已废弃：当日提醒改由 getWatchlistPurchaseCheck 从 cleared_holdings_history 动态生成，
    // 确保仅清零当天显示，次日自动消失
    return { ...detail, aiStatus: 'running', conditionOrderReminders: [] as string[] };
  }

  /**
   * 创建复盘时一次性后端跑完 5 类复盘（总览+个人已由 runAiAnalysis 覆盖，此处补剩余 3 类）：
   * 1) 板块复盘：计算并落库用户当日板块38战法评分（与个人复盘板块面板 / 月板块页同源，供直接展示）
   * 2) 关注股票复盘：后台异步任务，进度边跑边写库，前端轮询消费
   * 3) 渠道商股票复盘：同上，幂等；若确认环节增清单后新增股票，由确认步骤既有刷新/「AI 分析」按钮兜底
   * 三者串行，避免同时并发触发对 AI 配额/外部数据接口的瞬时压力；任一步失败仅告警不阻断
   */
  private async runCreationReviewBatch(userId: number, reviewId: number, stockCodes?: string[], targetDate?: string) {
    // 板块复盘：计算并落库板块38战法评分（best-effort，失败仅告警）；
    // 带持仓代码触发 backfillHeldSectors 补齐持仓真实板块，targetDate 与复盘日期同口径落库（面板进环节2读库命中）
    await boardMa38ScoreService.getAllIndicators(userId, stockCodes, false, targetDate).catch((e: any) =>
      logger.warn(`创建复盘-板块评分失败(不阻断): reviewId=${reviewId}, error=${e?.message}`)
    );
    // 关注股票复盘（幂等：status AI_RUNNING / 或进程内标记时自动跳过，重复调用不重复消费 AI）
    await this.runWatchlistPurchaseCheckAi(userId, reviewId).catch((e: any) =>
      logger.warn(`创建复盘-关注股票复盘失败(不阻断): reviewId=${reviewId}, error=${e?.message}`)
    );
    // 渠道商股票复盘（幂等同上）
    await this.runChannelHoldingCheckAi(userId, reviewId).catch((e: any) =>
      logger.warn(`创建复盘-渠道商股票复盘失败(不阻断): reviewId=${reviewId}, error=${e?.message}`)
    );
  }

  /**
   * 更新复盘记录
   */
  async updateReview(userId: number, id: number, data: UpdateReviewDto) {
    const db = getDb();
    const updateData: Record<string, any> = { updatedAt: new Date() };

    if (data.title !== undefined) updateData.title = data.title;
    if (data.reviewTime !== undefined) updateData.reviewTime = new Date(data.reviewTime);
    if (data.content !== undefined) updateData.content = data.content;
    if (data.note !== undefined) updateData.note = data.note;
    if (data.overallFeeling !== undefined) updateData.overallFeeling = data.overallFeeling;
    if (data.positionPercent !== undefined) updateData.positionPercent = data.positionPercent;
    if (data.status !== undefined) updateData.status = data.status;

    // WHERE 必须带 userId：仅靠 id + deletedAt 会允许越权修改他人复盘（IDOR）
    const result = await db
      .update(reviewRecords)
      .set(updateData)
      .where(and(
        eq(reviewRecords.id, id),
        eq(reviewRecords.userId, userId),
        isNull(reviewRecords.deletedAt)
      ));

    // drizzle + mysql2 返回值形态不固定（ResultSetHeader 或其数组包装），与 weeklyPlan.service 同款兜底
    const affectedRows = Number((result as any)?.affectedRows ?? (result as any)?.[0]?.affectedRows ?? 0);
    if (affectedRows === 0) {
      throw new Error('复盘记录不存在');
    }

    logger.info(`复盘记录已更新: id=${id}`);
    return this.getReviewById(userId, id);
  }

  /**
   * 完成个人复盘，保存所有笔记并标记状态为PERSONAL_REVIEWED
   */
  async completePersonalReview(userId: number, id: number, data: SavePersonalReviewsDto) {
    const db = getDb();
    const review = await this.getReviewById(userId, id);
    if (!review) {
      throw new Error('复盘记录不存在');
    }

    const holdingIds = data.personalReviews.map((item) => item.holdingId);
    if (holdingIds.length > 0) {
      // 归属校验：仅允许更新属于当前复盘的持仓，防止越权改他人笔记
      const ownedRows = await db
        .select({ id: reviewHoldings.id })
        .from(reviewHoldings)
        .where(and(eq(reviewHoldings.reviewId, id), inArray(reviewHoldings.id, holdingIds)));
      const ownedIds = new Set(ownedRows.map((r) => r.id));
      const invalid = holdingIds.filter((hid) => !ownedIds.has(hid));
      if (invalid.length > 0) {
        throw new Error(`存在不属于本复盘的持仓记录: ${invalid.join(',')}`);
      }
    }

    for (const item of data.personalReviews) {
      await db
        .update(reviewHoldings)
        .set({ personalNote: item.personalNote, updatedAt: new Date() })
        .where(and(eq(reviewHoldings.id, item.holdingId), eq(reviewHoldings.reviewId, id)));
    }

    await db
      .update(reviewRecords)
      .set({
        status: 'PERSONAL_REVIEWED',
        updatedAt: new Date(),
      })
      .where(and(eq(reviewRecords.id, id), isNull(reviewRecords.deletedAt)));

    logger.info(`个人复盘已完成: id=${id}`);
    return this.getReviewById(userId, id);
  }

  /**
   * 更新持股明细的个人笔记
   */
  async updateHoldingNote(userId: number, holdingId: number, personalNote: string) {
    const db = getDb();
    const owned = await this.verifyHoldingOwnership(userId, holdingId);
    if (!owned) {
      throw new Error('持股记录不存在');
    }
    await db
      .update(reviewHoldings)
      .set({ personalNote, updatedAt: new Date() })
      .where(eq(reviewHoldings.id, holdingId));

    const result = await db
      .select()
      .from(reviewHoldings)
      .where(eq(reviewHoldings.id, holdingId))
      .limit(1);

    return result[0];
  }

  /**
   * 删除复盘记录
   */
  async deleteReview(userId: number, id: number) {
    const db = getDb();

    // 1. 查询该复盘关联的 batchId 与复盘日期（用于级联清理快照 + 恢复板块评分）
    const [review] = await db
      .select({ batchId: reviewRecords.batchId, reviewTime: reviewRecords.reviewTime })
      .from(reviewRecords)
      .where(and(eq(reviewRecords.id, id), eq(reviewRecords.userId, userId)))
      .limit(1);

    // 2. 软删除复盘记录
    await db
      .update(reviewRecords)
      .set({ deletedAt: new Date(), deletedBy: 'system', updatedAt: new Date() })
      .where(and(eq(reviewRecords.id, id), eq(reviewRecords.userId, userId)));

    // 3. 级联硬删除关联的持仓快照（holding_snapshots 无 deletedAt，硬删除）
    //    避免图表 getHistoryByStock 查出脏数据
    if (review?.batchId) {
      const snapshotResult = await db
        .delete(holdingSnapshots)
        .where(and(eq(holdingSnapshots.userId, userId), eq(holdingSnapshots.batchId, review.batchId)));
      const deletedCount = Number((snapshotResult as any)?.affectedRows ?? (snapshotResult as any)?.[0]?.affectedRows ?? 0);
      logger.info(`删除复盘 id=${id} 级联清理快照: batchId=${review.batchId}, 影响行数=${deletedCount}`);
    }

    // 4. 恢复该复盘添加的板块评分：按 user_id + 复盘日期删除整批 sector_ma38_score，并失效内存缓存
    if (review?.reviewTime) {
      const scoreDate = toDateStr(review.reviewTime as any);
      try {
        const scoreResult = await db
          .delete(sectorMa38Score)
          .where(and(
            eq(sectorMa38Score.userId, userId),
            eq(sectorMa38Score.tradeDate, scoreDate),
          ));
        const removed = Number((scoreResult as any)?.affectedRows ?? (scoreResult as any)?.[0]?.affectedRows ?? 0);
        if (removed > 0) {
          logger.info(`删除复盘 id=${id} 已恢复板块评分: userId=${userId}, tradeDate=${scoreDate}, 影响行数=${removed}`);
        }
        boardMa38ScoreService.invalidateCache(userId);
      } catch (error: any) {
        logger.warn(`删除复盘 id=${id} 恢复板块评分失败(不阻断): ${error?.message || error}`);
      }
    }

    logger.info(`复盘记录已删除: id=${id}`);
    return { id, deletedAt: new Date().toISOString() };
  }

  /** 盈亏率兜底映射 dangerLevel（与 snapshot.service / 智能体 prompt 一致） */
  private resolveDangerLevelFromPnlRatio(pnlRatio: number): DangerLevel {
    if (pnlRatio <= -10) return 'danger';
    if (pnlRatio <= -5) return 'warning';
    return 'safe';
  }

  /** 归一化 dangerLevel 枚举 */
  private normalizeDangerLevel(level: string | null | undefined): DangerLevel {
    const s = String(level || '').toLowerCase();
    if (s === 'danger') return 'danger';
    if (s === 'warning') return 'warning';
    return 'safe';
  }

  /**
   * 从 review_holdings + stock_pool 构建权威 summary 数值
   * 财务字段来自持股明细；风险统计优先股池 dangerLevel，其次 AI 逐股结果，最后 pnlRatio 兜底
   */
  private async buildAuthoritativeAiSummary(
    userId: number,
    holdings: Array<SummaryHoldingRow & Record<string, unknown>>,
    tradeDateHint: string,
    aiStocks: any[] = [],
  ): Promise<Record<string, any>> {
    const validHoldings = holdings.filter((h) => Number(h.quantity) > 0);

    let totalMarketValue = 0;
    let totalCost = 0;
    let totalPnl = 0;
    let totalQuantity = 0;

    for (const h of validHoldings) {
      const qty = Number(h.quantity) || 0;
      const marketValue = Number(h.marketValue) || 0;
      const unrealizedPnlRaw = Number(h.unrealizedPnl);
      const costPrice = Number(h.costPrice) || 0;

      let lineCost = 0;
      if (Number.isFinite(unrealizedPnlRaw) && marketValue > 0) {
        lineCost = marketValue - unrealizedPnlRaw;
      } else if (qty > 0 && costPrice > 0) {
        lineCost = Math.round(qty * costPrice * 100) / 100;
      }

      const linePnl = Number.isFinite(unrealizedPnlRaw)
        ? unrealizedPnlRaw
        : Math.round((marketValue - lineCost) * 100) / 100;

      totalMarketValue += marketValue;
      totalCost += lineCost;
      totalPnl += linePnl;
      totalQuantity += qty;
    }

    totalMarketValue = Math.round(totalMarketValue * 100) / 100;
    totalCost = Math.round(totalCost * 100) / 100;
    totalPnl = Math.round(totalPnl * 100) / 100;
    const totalPnlRatio = totalCost > 0
      ? Math.round((totalPnl / totalCost) * 10000) / 100
      : 0;

    const codes = validHoldings
      .map((h) => String(h.stockCode || '').trim())
      .filter(Boolean);
    const poolRecords = codes.length
      ? await stockPoolService.getByStockCodes(userId, codes)
      : [];
    const poolDangerMap = new Map(poolRecords.map((p) => [p.stockCode, p.dangerLevel]));

    const aiDangerMap = new Map(
      (aiStocks || [])
        .filter((s) => s?.code)
        .map((s) => [String(s.code), s.dangerLevel]),
    );

    const riskStats = { danger: 0, warning: 0, safe: 0 };
    for (const h of validHoldings) {
      const code = String(h.stockCode || '').trim();
      let level: DangerLevel;
      const poolLevel = poolDangerMap.get(code);
      if (poolLevel) {
        level = this.normalizeDangerLevel(poolLevel);
      } else if (aiDangerMap.has(code)) {
        level = this.normalizeDangerLevel(aiDangerMap.get(code));
      } else {
        level = this.resolveDangerLevelFromPnlRatio(Number(h.pnlRatio) || 0);
      }
      riskStats[level] += 1;
    }

    const firstAiDate = (aiStocks || []).find((s) => s?.dataDate)?.dataDate;

    return {
      date: tradeDateHint || firstAiDate || null,
      totalStocks: validHoldings.length,
      totalQuantity,
      totalMarketValue,
      totalCost,
      totalPnl,
      totalPnlRatio,
      riskStats,
    };
  }

  /** 合并权威 summary 数值，保留 AI 生成的其他字段 */
  private mergeAuthoritativeSummary(
    existing: Record<string, any> | null | undefined,
    authoritative: Record<string, any>,
  ): Record<string, any> {
    return { ...(existing && typeof existing === 'object' ? existing : {}), ...authoritative };
  }

  /** 判断 summary 是否需要从权威持仓重算（市值为 0 或风险统计全 0） */
  private summaryNeedsHeal(
    summary: Record<string, any> | null | undefined,
    holdings: SummaryHoldingRow[],
  ): boolean {
    if (!summary || typeof summary !== 'object') return false;
    const validHoldings = holdings.filter((h) => Number(h.quantity) > 0);
    if (!validHoldings.length) return false;

    const expectedMarketValue = validHoldings.reduce(
      (sum, h) => sum + (Number(h.marketValue) || 0),
      0,
    );
    if (expectedMarketValue <= 0) return false;

    const currentMarketValue = Number(summary.totalMarketValue) || 0;
    if (currentMarketValue <= 0) return true;

    const rs = summary.riskStats;
    if (rs && typeof rs === 'object') {
      const riskSum = (Number(rs.danger) || 0) + (Number(rs.warning) || 0) + (Number(rs.safe) || 0);
      if (riskSum === 0) return true;
    } else {
      return true;
    }

    return false;
  }

  /**
   * 读取详情时自愈 aiReviewResult.summary（历史占位 0 值）
   * 检测到需修正时同步回写 DB，后续 GET 不再重复写库
   */
  private async healAiReviewSummaryIfNeeded(
    userId: number,
    reviewId: number,
    review: Record<string, any>,
    holdings: SummaryHoldingRow[],
  ) {
    const aiResult = review.aiReviewResult;
    if (!aiResult || typeof aiResult !== 'object') return review;
    if (!this.summaryNeedsHeal(aiResult.summary, holdings)) return review;

    const tradeDateHint = toDateStr(review.reviewTime);
    const authoritative = await this.buildAuthoritativeAiSummary(
      userId,
      holdings,
      tradeDateHint,
      Array.isArray(aiResult.stocks) ? aiResult.stocks : [],
    );
    aiResult.summary = this.mergeAuthoritativeSummary(aiResult.summary, authoritative);

    const db = getDb();
    await db
      .update(reviewRecords)
      .set({ aiReviewResult: aiResult, updatedAt: new Date() })
      .where(
        and(
          eq(reviewRecords.id, reviewId),
          eq(reviewRecords.userId, userId),
          isNull(reviewRecords.deletedAt),
        ),
      );
    logger.info(`AI复盘 summary 已自愈: reviewId=${reviewId}`);
    return review;
  }

  /**
   * 用腾讯日K收盘价强制覆盖 AI 结果中的行情事实字段
   * 取不到则置空/null，禁止保留模型编造值（如假 dataDate）
   */
  private async applyAuthoritativeQuotesToAiResult(
    parseResult: Record<string, any>,
    holdings: Array<{ stockCode?: string | null; latestPrice?: any; stockName?: string | null }>,
    tradeDateHint: string,
  ) {
    const stockList: any[] = Array.isArray(parseResult.stocks) ? parseResult.stocks : [];
    if (!stockList.length) return;

    for (const stock of stockList) {
      const code = String(stock?.code || '').trim();
      if (!code) continue;
      const holding = holdings.find(h => String(h.stockCode) === code);
      const quoteRes = await dataFetch.kline.getClose(code, tradeDateHint);
      const quote = quoteRes.success ? quoteRes.data : null;

      if (!quote) {
        // 不知则空置，清除可能的编造值
        stock.price = holding?.latestPrice != null ? Number(holding.latestPrice) : null;
        stock.currentPrice = stock.price;
        stock.changePct = null;
        stock.volume = null;
        stock.dataDate = null;
        logger.warn(`AI复盘权威行情缺失，已清空编造字段: ${code}`);
        continue;
      }

      stock.price = quote.close;
      stock.currentPrice = quote.close;
      stock.changePct = quote.changePct;
      stock.volume = formatVolumeText(quote.volume) || null;
      stock.dataDate = quote.tradeDate;
      if (holding?.stockName && !stock.name) {
        stock.name = holding.stockName;
      }
    }

    // summary.date 若存在，对齐复盘交易日（有权威日则用权威日）
    if (parseResult.summary && typeof parseResult.summary === 'object') {
      const firstDate = stockList.find(s => s.dataDate)?.dataDate;
      if (firstDate) {
        parseResult.summary.date = firstDate;
      } else if (tradeDateHint) {
        parseResult.summary.date = tradeDateHint;
      } else {
        parseResult.summary.date = null;
      }
    }
  }

  /**
   * 与个人复盘页一致的持股排序：未编辑 → 草稿 → 已完成；同档按 id 升序
   */
  private sortHoldingsForAi<T extends { personalReviewStatus?: string | null; id?: number }>(
    holdings: T[],
  ): T[] {
    const order: Record<string, number> = { COMPLETED: 2, DRAFT: 1 };
    return [...holdings].sort((a, b) => {
      const aOrder = a.personalReviewStatus ? (order[a.personalReviewStatus] ?? 0) : 0;
      const bOrder = b.personalReviewStatus ? (order[b.personalReviewStatus] ?? 0) : 0;
      if (aOrder !== bOrder) return aOrder - bOrder;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });
  }

  /** 组装持仓权威行情行（禁止模型编造行情） */
  private buildHoldingAuthorityLine(h: {
    stockCode?: string | null;
    stockName?: string | null;
    quantity?: any;
    costPrice?: any;
    latestPrice?: any;
  }): string {
    return `${h.stockCode} | ${h.stockName} | ${h.quantity} | ${h.costPrice} | ${h.latestPrice}`;
  }

  /**
   * 查询某股票 MA3/MA8 相差值历史（升序，供前端曲线图展示）
   */
  async getMaDiffHistory(
    userId: number,
    stockCode: string,
    limit = 60,
  ): Promise<Array<{ tradeDate: string; ma3: number | null; ma8: number | null; diffPct: number | null }>> {
    const db = getDb();
    const rows = await db
      .select({
        tradeDate: stockMaDiffHistory.tradeDate,
        ma3: stockMaDiffHistory.ma3,
        ma8: stockMaDiffHistory.ma8,
        diffPct: stockMaDiffHistory.diffPct,
      })
      .from(stockMaDiffHistory)
      .where(and(
        eq(stockMaDiffHistory.userId, userId),
        eq(stockMaDiffHistory.stockCode, stockCode),
      ))
      .orderBy(asc(stockMaDiffHistory.tradeDate))
      .limit(Math.max(1, Math.min(limit, 200)));
    return rows.map((r) => ({
      tradeDate: String(r.tradeDate || ''),
      ma3: r.ma3 != null ? Number(r.ma3) : null,
      ma8: r.ma8 != null ? Number(r.ma8) : null,
      diffPct: r.diffPct != null ? Number(r.diffPct) : null,
    }));
  }

  /**
   * 构建单只股票的技术指标权威快照（BOLL/MACD/KDJ/SKDJ + RSI/ATR/Supertrend/Volume/Fibonacci/SMC + 战法维度）
   * 供逐股 AI 复盘注入：模型必须基于数值判断，禁止编造指标；
   * 日K拉取失败或窗口不足返回空串（调用方注入占位，不阻断 AI）
   * @param stockCode 证券代码
   * @param userId 用户 ID（回退查询 stock_pool 回跌线数值用）
   * @param h 复盘持股行（可含 review_holdings 固化的警戒价/撤离价）
   * @returns { text: 快照文本块（含标题），不可用时为 ''；signals: 战法权威数值信号，不可用为 null }
   */
  private async buildIndicatorAuthorityBlock(
    stockCode: string,
    userId: number,
    h?: { warningPrice?: any; withdrawalPrice?: any },
    strategyMetas: EnabledStrategyMeta[] = [],
  ): Promise<{ text: string; signals: StrategySignals | null }> {
    try {
      // 功能维度快照：与股票测评共用 techIndicatorSnapshot.provider，保证两条链路数值与口径一致
      const baseText = await buildTechIndicatorSnapshot(stockCode);
      if (!baseText) return { text: '', signals: null };

      // ===== 战法维度权威快照（动态：仅输出启用且有内置计算实现的战法） =====
      // 由共享服务统一计算战法信号（回跌线/38战法/MACD/MACD快速），与股票测评口径一致、一处修改处处同步
      const strategyBlock = await strategyIndicatorService.buildStrategyAuthorityBlock(
        stockCode,
        userId,
        { warningPrice: h?.warningPrice, withdrawalPrice: h?.withdrawalPrice },
        strategyMetas,
      );

      return {
        text: strategyBlock.text ? `${baseText}\n${strategyBlock.text}` : baseText,
        signals: strategyBlock.signals,
      };
    } catch (error: any) {
      logger.warn(`构建 ${stockCode} 技术指标快照失败: ${error?.message || error}`);
      return { text: '', signals: null };
    }
  }

  /**
   * 构建关联事件分析上下文（复盘 AI 注入用）
   * 仅作分析参考，模型不得编造事件详情与行情；无关联事件时返回空串
   */
  private async buildEventsContext(userId: number, stockCodes: string[]): Promise<string> {
    const codes = Array.from(new Set((stockCodes || []).map((c) => String(c || '').trim()).filter(Boolean)));
    if (!codes.length) return '';
    const lines: string[] = [];
    for (const code of codes) {
      const events = await investmentEventService.getEventsByStock(userId, code);
      if (!events.length) continue;
      for (const e of events) {
        const evaluated = e.evaluatedAt ? toDateStr(e.evaluatedAt) : '';
        const suggest = String(e.aiSuggest || '').trim().slice(0, 120);
        lines.push(
          `- 股票：${code}｜事件：${e.title}｜等级：${e.level}｜状态：${e.status}｜AI建议：${suggest || '无'}｜评估时间：${evaluated || '未评估'}`,
        );
      }
    }
    if (!lines.length) return '';
    return [
      '【关联事件（仅供分析参考，禁止编造其详情与行情，不得对抗服务端权威覆盖）】',
      ...lines,
    ].join('\n');
  }

  /**
   * 构建关注事件复盘上下文（AI 总览注入用）
   * 覆盖用户全部「关注中」事件（不限是否关联持仓股），已过关注到期时间的不注入；
   * 无关注事件时返回空串
   */
  private async buildFollowingEventsContext(userId: number): Promise<string> {
    const db = getDb();
    const rows = await db
      .select()
      .from(investmentEvents)
      .where(and(
        eq(investmentEvents.userId, userId),
        isNull(investmentEvents.deletedAt),
        // 仅复盘关注中/紧急事件，忽略与搁置的不参与
        inArray(investmentEvents.status, ['FOLLOWING', 'URGENT']),
        // 已过关注到期时间的事件视为不再关注（与前端 isFollowExpired 口径一致）
        or(isNull(investmentEvents.followExpireAt), gt(investmentEvents.followExpireAt, new Date())),
      ))
      .orderBy(desc(investmentEvents.followedAt), desc(investmentEvents.id))
      .limit(20);
    if (!rows.length) return '';

    // 批量取关联股票，帮助 AI 将事件与持仓/个股关联
    const ids = rows.map((r) => r.id);
    const stockRows = await db
      .select({
        eventId: investmentEventStocks.eventId,
        stockCode: investmentEventStocks.stockCode,
        stockName: investmentEventStocks.stockName,
      })
      .from(investmentEventStocks)
      .where(inArray(investmentEventStocks.eventId, ids));
    const stocksByEvent = new Map<number, string[]>();
    for (const s of stockRows) {
      const arr = stocksByEvent.get(s.eventId) || [];
      arr.push(s.stockName ? `${s.stockCode}(${s.stockName})` : s.stockCode);
      stocksByEvent.set(s.eventId, arr);
    }

    const lines = rows.map((e) => {
      const occurred = e.occurredAt ? toDateStr(e.occurredAt) : '';
      const suggest = String(e.aiSuggest || '').trim().slice(0, 120);
      const stocks = (stocksByEvent.get(e.id) || []).join('、') || '无';
      return `- 事件：${e.title}｜等级：${e.level}｜状态：${e.status}｜发生时间：${occurred}｜关联股票：${stocks}｜AI建议：${suggest || '无'}`;
    });

    return [
      '【关注事件（用户关注中的投资事件，需在 eventReview 中逐条复盘；仅供分析参考，禁止编造其详情与行情，不得对抗服务端权威覆盖）】',
      ...lines,
    ].join('\n');
  }

  /**
   * 构建上次复盘对照上下文（逐股 AI 注入用）
   * 查最近 1 条该股的历史复盘持股（排除当前复盘）：上次 AI 建议/个人笔记/当时价格/当时盈亏/当时警戒撤离价，
   * 并计算当前价较上次复盘价的涨跌幅，供 AI 先评估「上次建议兑现情况」再做本次判断。
   * 查询条件比「上一条记录」接口宽：AI 建议或个人笔记任一非空即有对照价值（笔记可能未写但 AI 建议在）。
   * 无历史记录返回空串；查询失败 best-effort 返回空串不阻断。
   */
  private async buildPreviousReviewContext(
    userId: number,
    stockCode: string,
    excludeReviewId: number,
    currentPrice: number | null | undefined,
  ): Promise<string> {
    try {
      const db = getDb();
      const rows = await db
        .select({
          reviewTime: reviewRecords.reviewTime,
          aiSuggestion: reviewHoldings.aiSuggestion,
          personalNote: reviewHoldings.personalNote,
          latestPrice: reviewHoldings.latestPrice,
          pnlRatio: reviewHoldings.pnlRatio,
          warningPrice: reviewHoldings.warningPrice,
          withdrawalPrice: reviewHoldings.withdrawalPrice,
        })
        .from(reviewHoldings)
        .innerJoin(reviewRecords, eq(reviewHoldings.reviewId, reviewRecords.id))
        .where(
          and(
            eq(reviewRecords.userId, userId),
            eq(reviewHoldings.stockCode, stockCode),
            ne(reviewHoldings.reviewId, excludeReviewId),
            isNull(reviewRecords.deletedAt),
            or(
              and(isNotNull(reviewHoldings.aiSuggestion), ne(reviewHoldings.aiSuggestion, '')),
              and(isNotNull(reviewHoldings.personalNote), ne(reviewHoldings.personalNote, '')),
            ),
          ),
        )
        .orderBy(desc(reviewRecords.reviewTime))
        .limit(1);

      const prev = rows[0];
      if (!prev) return '';

      const lines: string[] = [`【上次复盘对照｜${toDateStr(prev.reviewTime)}｜权威记录】`];
      const suggestion = String(prev.aiSuggestion || '').trim();
      const note = String(prev.personalNote || '').trim();
      if (suggestion) lines.push(`上次AI建议：${suggestion.slice(0, 120)}`);
      if (note) lines.push(`上次个人笔记：${note.slice(0, 120)}`);

      const prevPnl = Number(prev.pnlRatio);
      lines.push(`上次复盘时盈亏：${
        prev.pnlRatio != null && Number.isFinite(prevPnl) ? `${prevPnl.toFixed(2)}%` : '未知'
      }`);

      // 当前价较上次复盘价涨跌幅（任一价格缺失则标注未知，不编造）
      const prevPrice = prev.latestPrice != null ? Number(prev.latestPrice) : null;
      const curPrice = currentPrice != null ? Number(currentPrice) : null;
      if (
        prevPrice != null && Number.isFinite(prevPrice) && prevPrice > 0 &&
        curPrice != null && Number.isFinite(curPrice) && curPrice > 0
      ) {
        const changePct = ((curPrice - prevPrice) / prevPrice) * 100;
        lines.push(
          `较上次复盘价涨跌：${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%（上次 ${prevPrice.toFixed(2)} → 当前 ${curPrice.toFixed(2)}）`,
        );
      } else {
        lines.push('较上次复盘价涨跌：未知（价格数据缺失）');
      }

      const prevWarning = prev.warningPrice != null ? Number(prev.warningPrice) : null;
      const prevWithdrawal = prev.withdrawalPrice != null ? Number(prev.withdrawalPrice) : null;
      if (prevWarning != null && Number.isFinite(prevWarning)) lines.push(`当时警戒价：${prevWarning}`);
      if (prevWithdrawal != null && Number.isFinite(prevWithdrawal)) lines.push(`当时撤离价：${prevWithdrawal}`);

      lines.push(
        '要求：assessment 开头先用一句话评估上次建议/判断的兑现情况（兑现/部分兑现/未兑现/无法评估，计入 80 字内），再给出本次判断；以上数值禁止改写。',
      );
      return lines.join('\n');
    } catch (error: any) {
      logger.warn(`构建上次复盘对照失败(不阻断): code=${stockCode}, error=${error?.message || error}`);
      return '';
    }
  }

  /**
   * 构建大盘环境上下文（总览/逐股 AI 注入用）
   * 先经 marketBreadthService.getOrRefresh 保证 market.json 新鲜（自带新鲜度判断，逐股复用不重复请求；
   * maxAgeMinutes 放宽到 30 分钟——复盘多为盘后场景，收盘数据不再变化），
   * 再复用热点快照服务的 formatMarketBreadthBlock 输出（指数/涨跌家数/涨跌停）。
   * 刷新与格式化均失败返回空串，不阻断、不编造。
   */
  private async buildMarketContextBlock(): Promise<string> {
    try {
      await marketBreadthService
        .getOrRefresh({ maxAgeMinutes: 30 })
        .catch((e: any) => logger.warn(`大盘广度刷新失败(不阻断): ${e?.message || e}`));
      return hotspotSnapshotService.formatMarketBreadthBlock() || '';
    } catch (error: any) {
      logger.warn(`构建大盘环境上下文失败(不阻断): ${error?.message || error}`);
      return '';
    }
  }

  /**
   * 构建个股板块归属上下文（逐股 AI 注入用，仅 A 股）
   * 优先取股池 stock_pool.industry（与股票测评同口径），为空时在线查询所属板块兜底（best-effort）。
   * 取不到返回空串（AI 无板块信息可依据，不编造）；返回行提示对照涨幅榜判断板块热度。
   */
  private async buildStockSectorContext(stockCode: string): Promise<string> {
    try {
      const db = getDb();
      const [row] = await db
        .select({ industry: stockPool.industry })
        .from(stockPool)
        .where(and(eq(stockPool.stockCode, stockCode), isNull(stockPool.deletedAt)))
        .limit(1);
      let industry = row?.industry || null;
      if (!industry) {
        industry =
          (await stockSectorService.fetchSectorNames(stockCode).catch(() => [])).join('、') || null;
      }
      if (!industry) return '';
      return `【个股板块归属】${industry}（请对照输入中的今日板块涨幅榜判断板块热度：入榜=板块强势，未入榜=板块热度一般；禁止编造板块涨跌幅）`;
    } catch (error: any) {
      logger.warn(`构建个股板块上下文失败(不阻断): code=${stockCode}, error=${error?.message || error}`);
      return '';
    }
  }

  /** 落库 aiReviewResult（含 progress），边跑边写 */
  /**
   * 判断 AI analysis 是否为无信息量占位文案（如「暂无权威支撑位数据」）。
   * 只匹配开头，避免误伤「前期暂无支撑、现回落至XX」这类含真实判断的文案。
   */
  private isPlaceholderAnalysis(text: unknown): boolean {
    if (typeof text !== 'string') return true;
    return /^(暂无|暂无法确认|无权威|数据缺失|快照缺失|不可用|缺少)/.test(text.trim());
  }

  /**
   * 清洗 AI 输出的结构化分析字段（兜底）：
   * indicatorAnalysis/strategyAnalysis 每项 analysis 为空或占位文案 → 置 null，
   * 前端按 null 显示「-」，杜绝「暂无权威XX数据」类文案误导为数据源缺失。
   * 为什么放在服务端：模型可能不服从「占位输出 null」指令（系统提示词表达规则冲突），
   * 落库前统一清洗保证展示口径一致，历史脏数据也可通过重跑 AI 覆盖。
   */
  private sanitizeAiAnalysisFields(matched: Record<string, any>): void {
    if (Array.isArray(matched.indicatorAnalysis)) {
      matched.indicatorAnalysis = matched.indicatorAnalysis.map((it: any) =>
        it && typeof it === 'object'
          ? { ...it, analysis: this.isPlaceholderAnalysis(it?.analysis) ? null : it.analysis }
          : it,
      );
    }
    if (Array.isArray(matched.strategyAnalysis)) {
      matched.strategyAnalysis = matched.strategyAnalysis.map((it: any) =>
        it && typeof it === 'object'
          ? { ...it, analysis: this.isPlaceholderAnalysis(it?.analysis) ? null : it.analysis }
          : it,
      );
    }
  }

  private async persistAiReviewResult(
    userId: number,
    reviewId: number,
    aiReviewResult: Record<string, any>,
  ) {
    const db = getDb();
    const aiUpdateData: Record<string, any> = {
      aiReviewResult,
      updatedAt: new Date(),
    };
    await db
      .update(reviewRecords)
      .set(aiUpdateData)
      .where(
        and(
          eq(reviewRecords.id, reviewId),
          eq(reviewRecords.userId, userId),
          isNull(reviewRecords.deletedAt),
        ),
      );
  }

  /**
   * 单请求四角色灰度判定（提示词侧）：命中时逐股/总览提示词才允许并强制 roleViews。
   * 与 aiMode.provider 共用同一判定函数，避免两处口径漂移；结果按模式缓存，一次复盘只查一次。
   */
  private async resolveRoleViewsPromptGate(
    userId: number,
    modeId: number,
    cache?: Map<number, boolean>,
  ): Promise<boolean> {
    if (cache?.has(modeId)) return cache.get(modeId)!;
    try {
      const row = await aiModeService.getById(modeId);
      const gate = await resolveSinglePassRolesGate((row as any)?.agentConfig ?? null, userId);
      cache?.set(modeId, gate.active);
      return gate.active;
    } catch (error: any) {
      logger.warn(
        `[ai-review] 单请求四角色灰度判定失败，按并行路径提示词处理: modeId=${modeId}, error=${error?.message || error}`,
      );
      cache?.set(modeId, false);
      return false;
    }
  }

  /**
   * 复盘总览单步执行（M3 第 1 条）
   *
   * 全量走 review_overview_v1（rule 校验 → llm → rule 归一化），失败直接抛错（fail_fast）。
   *
   * 失败类别（结构化）：QUOTA_BLOCKED / INVALID_DEFINITION / LLM_CALL，
   * 挂在抛出错误的 category 上，避免前端依赖文案；总览不是 1+N，没有 items 数组。
   */
  private async runOverviewAiStep(
    userId: number,
    reviewId: number,
    mode: { id: number; modeName: string },
    model: { id: number; modelName: string },
    prompt: string,
    memos: any[] = [],
    reviewDate = '',
  ) {
    let outcome: WorkflowRunOutcome | null = null;
    let thrown: any = null;
    try {
      // 多角色模式的 1 个 llm 节点实际打「角色数 + 1」次，预检必须按真实次数而不是节点数
      const modeFactor = await resolveModeLlmCallFactor(mode.id);
      outcome = await runWorkflow({
        workflowKey: REVIEW_OVERVIEW_WORKFLOW_KEY,
        userId,
        triggerType: 'API',
        // memoContext 节点读取 input.memos 自行拼装，prompt 保持未拼接状态，避免重复注入
        input: { modeId: mode.id, modelId: model.id, input: prompt, memos, reviewDate },
        expectedLlmCalls: modeFactor.factor,
        bizKey: `review_overview:${reviewId}`,
      });
    } catch (error: any) {
      thrown = error;
      logger.warn(`[ai-workflow] 复盘总览工作流异常: reviewId=${reviewId}, error=${error?.message || error}`);
    }

    const result = (outcome?.output as Record<string, any> | null)?.result;
    if ((outcome?.status === 'SUCCESS' || outcome?.status === 'PARTIAL') && result && typeof result === 'object') {
      return result;
    }

    const errorMessage = outcome?.errorMessage ?? String(thrown?.message || '复盘总览工作流执行失败');
    const blocked = Boolean(outcome?.fallbackBlocked)
      || String(thrown?.errorCode || '') === 'QUOTA_PREFLIGHT_EXCEEDED';
    const error: any = thrown || new Error(`[${outcome?.fallbackBlocked || 'workflow'}] ${errorMessage}`);
    const rawCode = String((thrown as any)?.errorCode || '');
    error.category = blocked
      ? 'QUOTA_BLOCKED'
      : (rawCode.includes('INVALID_DEFINITION') || rawCode.includes('HANDLER_NOT_REGISTERED')
        ? 'INVALID_DEFINITION'
        : 'LLM_CALL');
    throw error;
  }

  /**
   * 筛选本次复盘相关备忘：命中复盘日期 + 持仓股票代码/持仓所属行业。
   * 失败不阻断复盘（返回空数组），避免备忘模块故障影响主链路。
   */
  private async listReviewMemos(userId: number, holdings: AiHoldingRow[], tradeDateHint: string) {
    try {
      const stockCodes = holdings
        .map((h) => String(h.stockCode || '').trim())
        .filter(Boolean);
      const industries = await this.getHoldingIndustries(stockCodes);
      return await memosService.listRelevantForReview(userId, {
        reviewDate: tradeDateHint || toDateStr(new Date()),
        stockCodes,
        industries,
        limit: 20,
      });
    } catch (error: any) {
      logger.warn(`[review-memo] 读取本次相关备忘失败（不阻断复盘）: ${error?.message || error}`);
      return [];
    }
  }

  /** 批量读取持仓股票所属行业（stock_pool.industry），用于板块级备忘匹配 */
  private async getHoldingIndustries(codes: string[]): Promise<string[]> {
    const unique = Array.from(new Set((codes || []).map((code) => String(code || '').trim()).filter(Boolean)));
    if (!unique.length) return [];
    try {
      const rows = await getDb()
        .select({ industry: stockPool.industry })
        .from(stockPool)
        .where(inArray(stockPool.stockCode, unique));
      return Array.from(new Set(rows.map((row) => String(row.industry || '').trim()).filter(Boolean)));
    } catch {
      return [];
    }
  }

  /** 备忘 → 轻量引用（前端「本次参考备忘录」展示用） */
  private toMemoRef(memo: any): Record<string, any> {
    const targets = Array.isArray(memo?.targets) ? memo.targets : [];
    const targetsText = targets
      .map((target: any) => {
        if (target?.targetType === 'STOCK') {
          return target.targetName ? `${target.targetName}(${target.targetCode})` : String(target.targetCode || '');
        }
        return target?.targetName ? `板块：${target.targetName}` : '';
      })
      .filter(Boolean)
      .join('、');
    const start = memo?.eventStartDate ? String(memo.eventStartDate).slice(0, 10) : '';
    const end = memo?.eventEndDate ? String(memo.eventEndDate).slice(0, 10) : '';
    return {
      id: Number(memo?.id ?? 0),
      title: String(memo?.title || String(memo?.content || '').slice(0, 40) || `备忘#${memo?.id ?? ''}`),
      impactDirection: String(memo?.impactDirection || ''),
      eventPeriod: start && end ? `${start}~${end}` : (start ? `${start} 起` : (end ? `至 ${end}` : '')),
      targets: targetsText,
    };
  }

  /**
   * 单步带重试（最多 AI_STEP_MAX_ATTEMPTS 次，含首次）
   */
  private async runAiStepWithRetry<T>(
    label: string,
    onAttempt: (attempt: number) => Promise<T>,
  ): Promise<T> {
    let lastError = '未知错误';
    for (let attempt = 1; attempt <= AI_STEP_MAX_ATTEMPTS; attempt++) {
      try {
        return await onAttempt(attempt);
      } catch (error: any) {
        // 配额拦截不重试：重试只会反复建 run/重复预检，且永远不会成功
        if (error?.category === 'QUOTA_BLOCKED') throw error;
        lastError = error?.message || String(error);
        logger.warn(
          `AI复盘步骤失败将重试: ${label}, attempt=${attempt}/${AI_STEP_MAX_ATTEMPTS}, error=${lastError}`,
        );
      }
    }
    throw new Error(
      `AI复盘失败：${label} 已重试 ${AI_STEP_MAX_ATTEMPTS} 次仍失败（${lastError}）`,
    );
  }

  /**
   * 执行 AI 复盘：先总览，再按个人复盘顺序逐股串行；每步最多重试 20 次
   * 边跑边落库；已有总览/个股 AI 时续跑跳过（completeReview 默认续跑）
   */
  private async runAiAnalysis(userId: number, reviewId: number, opts?: { force?: boolean }) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) {
      throw new Error('复盘记录不存在');
    }

    // 按证券类型预解析 智能体：总览用股票模式；逐股按类型选择，未配置类型模式时回退股票模式
    const modesByType = {
      STOCK: await this.resolveAiReviewModeByType('STOCK', { requireEnabled: true }),
      ETF: await this.resolveAiReviewModeByType('ETF', { requireEnabled: true }),
      CB: await this.resolveAiReviewModeByType('CB', { requireEnabled: true }),
    };
    const mode = modesByType.STOCK;
    if (!mode) {
      throw new Error('未配置复盘智能体，请先在常用设置中选择启用中的智能体');
    }

    const model = await aiModelService.getDefaultEnabled();
    if (!model) {
      throw new Error('未配置可用的AI模型，请先在AI模型页配置');
    }

    const tradeDateHint = toDateStr(review.reviewTime);
    // 显式放宽为 AiHoldingRow：sortHoldingsForAi 的泛型约束较窄，若不标注会导致 holdings 被收窄为仅 personalReviewStatus/id 两字段
    const holdings = this.sortHoldingsForAi<AiHoldingRow>((review.holdings || []) as AiHoldingRow[]);
    const usedAiMode: UsedAiModeSummary = { id: mode.id, modeName: mode.modeName };

    const existing = (review.aiReviewResult && typeof review.aiReviewResult === 'object')
      ? (review.aiReviewResult as Record<string, any>)
      : {};

    let summary = existing.summary || null;
    let overallAnalysis = existing.overallAnalysis || null;
    let suggestions = Array.isArray(existing.suggestions) ? existing.suggestions : [];
    /** 关注事件复盘（AI 总览产出，逐条评估用户关注中的事件；旧数据无此字段为空数组） */
    let eventReview: Array<{ title: string; review: string }> = Array.isArray(existing.eventReview)
      ? existing.eventReview
      : [];
    /** 本次实际注入的备忘引用（由后端按复盘日期 + 持仓标的筛选，非模型产出） */
    let memoRefs: Array<Record<string, any>> = Array.isArray(existing.memoRefs) ? [...existing.memoRefs] : [];
    const stocks: any[] = Array.isArray(existing.stocks) ? [...existing.stocks] : [];
    /** 各证券类型实际使用的 智能体快照（按 type 一条，供前端展示三模式分流） */
    let usedAiModes: Array<{ type: 'STOCK' | 'ETF' | 'CB'; id: number; modeName: string }> =
      Array.isArray(existing.usedAiModes) ? [...existing.usedAiModes] : [];
    if (!usedAiModes.some((u) => u.type === 'STOCK')) {
      usedAiModes.unshift({ type: 'STOCK', id: mode.id, modeName: mode.modeName });
    }

    let reviewEventContext: any = existing.eventContext || null;
    let stockEventMap = new Map<string, ReviewEventItem[]>();
    let overviewEventBlock = '';
    // 复盘事件上下文：一次构建/复用快照，总览与逐股共用（失败不阻断复盘）
    try {
      const prepared = await investmentEventReviewService.prepareForAi({
        userId,
        reviewId,
        view: 'AS_OF',
        aiConfig: { modeId: Number(mode.id), modelId: Number(model?.id || 0) },
      });
      if (prepared.context) reviewEventContext = prepared.context;
      stockEventMap = prepared.stockEventMap;
      overviewEventBlock = prepared.overviewBlock;
    } catch (eventCtxError: any) {
      logger.warn(`[ai-review] 事件上下文准备失败（不阻断复盘）: reviewId=${reviewId}, ${eventCtxError?.message || eventCtxError}`);
    }

    const buildResult = (progress: AiReviewProgress) => ({
      summary,
      overallAnalysis,
      eventReview,
      memoRefs,
      eventContext: reviewEventContext,
      suggestions,
      stocks,
      usedAiMode,
      usedAiModes,
      progress,
    });

    try {
      // ---------- 步骤 0：总览（已有 summary 则跳过） ----------
      if (!summary) {
        await this.persistAiReviewResult(
          userId,
          reviewId,
          buildResult({
            phase: 'overall',
            currentCode: null,
            currentIndex: 0,
            total: holdings.length,
            attempt: 1,
            maxAttempts: AI_STEP_MAX_ATTEMPTS,
            message: '正在进行 AI 总览复盘…',
          }),
        );

        const overallParsed = await this.runAiStepWithRetry('总览复盘', async (attempt) => {
          await this.persistAiReviewResult(
            userId,
            reviewId,
            buildResult({
              phase: 'overall',
              currentCode: null,
              currentIndex: 0,
              total: holdings.length,
              attempt,
              maxAttempts: AI_STEP_MAX_ATTEMPTS,
              message: `正在进行 AI 总览复盘（第 ${attempt}/${AI_STEP_MAX_ATTEMPTS} 次）`,
            }),
          );

          // 本次相关备忘：命中复盘日期 + 持仓股/持仓板块的备忘（legacy 与工作流共用同一份数据）
          const relatedMemos = await this.listReviewMemos(userId, holdings, tradeDateHint);
          memoRefs = relatedMemos.map((memo) => this.toMemoRef(memo));

          // 单请求四角色灰度命中时，总览也要求顶层 roleViews（服务端不消费，仅保证四视角产出）
          const overviewRoleViews = await this.resolveRoleViewsPromptGate(userId, Number(mode.id));
          const input = [
            '【任务】持仓总览复盘。只输出总览，不要逐股长文。',
            overviewRoleViews
              ? '【输出 JSON 顶层字段】summary、overallAnalysis、eventReview、suggestions、roleViews；stocks 必须为 []。'
              : '【输出 JSON 顶层字段】summary、overallAnalysis、eventReview、suggestions；stocks 必须为 []。',
            ...(overviewRoleViews
              ? ['roleViews 为对象，必须含 short、long、industry、volume 四个键（依次为短中期/长期/行业板块/量能资金观点），每条≤80字，必须真正不同。']
              : []),
            // 结构化行情适合度：驱动系统主题色（后端在复盘完成时按此结论切换正常/轻松/警戒）
            '【行情适合度】summary 必须额外输出 marketSuitability（仅取 SUITABLE=适合投资 / NEUTRAL=中性观望 / UNSUITABLE=不适合投资）与 marketSuitabilityReason（≤50字，结合大盘环境、板块强弱与持仓风险说明理由）。',
            'eventReview 为数组：对输入【本次纳入事件】逐条复盘，每项 { "title": "<事件标题，须与输入一致>", "review": "<复盘评估：事件当前进展判断 + 对持仓操作的影响与建议，≤80字>" }；无【本次纳入事件】输入时 eventReview 输出 []。',
            '【权威行情｜price/changePct/volume/dataDate 禁止编造假日期】',
            '代码 | 名称 | 数量 | 成本价 | 现价',
            ...holdings.map((h) => this.buildHoldingAuthorityLine(h)),
            tradeDateHint ? `复盘交易日=${tradeDateHint}` : '',
            // 大盘环境 + 今日板块涨幅榜（总览视角：结合大盘/板块强弱评估整体持仓状态）
            await this.buildMarketContextBlock(),
            hotspotSnapshotService.buildTodaySectorRankCompact() ?? '',
            overviewEventBlock,
          ].filter(Boolean).join('\n');

          // M3 第 1 条：总览是单次聚合调用（非 1+N），灰度命中走工作流，否则原路径
          const result = await this.runOverviewAiStep(userId, reviewId, mode, model, input, relatedMemos, tradeDateHint);
          if (result.parseStatus !== 'success' || !result.parseResult) {
            throw new Error(result.errorMessage || '总览解析失败');
          }
          if (!result.parseResult.summary || typeof result.parseResult.summary !== 'object') {
            throw new Error('总览结果缺少 summary');
          }
          return result.parseResult;
        });

        // 总览无 stocks 时行情覆盖会早退；在此对齐 summary.date，并用权威持仓重算财务/风险统计
        await this.applyAuthoritativeQuotesToAiResult(overallParsed, holdings, tradeDateHint);
        const authoritativeAfterOverall = await this.buildAuthoritativeAiSummary(
          userId,
          holdings,
          tradeDateHint,
          [],
        );
        summary = this.mergeAuthoritativeSummary(overallParsed.summary, authoritativeAfterOverall);
        // 归一化行情适合度结论：只保留 SUITABLE/NEUTRAL/UNSUITABLE，非法或缺省置 null（后续按“保持当前主题”处理）
        summary.marketSuitability = reviewThemeService.normalizeMarketSuitability(
          summary.marketSuitability ?? (overallParsed as any).marketSuitability,
        );
        if (typeof summary.marketSuitabilityReason === 'string') {
          summary.marketSuitabilityReason = summary.marketSuitabilityReason.slice(0, 100);
        }
        overallAnalysis = overallParsed.overallAnalysis ?? null;
        suggestions = Array.isArray(overallParsed.suggestions) ? overallParsed.suggestions : [];
        // 关注事件复盘结果归一化：仅保留 title/review 均非空的条目
        eventReview = Array.isArray(overallParsed.eventReview)
          ? (overallParsed.eventReview as any[])
            .map((item) => ({
              title: String(item?.title || '').trim(),
              review: String(item?.review || '').trim(),
            }))
            .filter((item) => item.title && item.review)
          : [];

        await this.persistAiReviewResult(
          userId,
          reviewId,
          buildResult({
            phase: 'stock',
            currentCode: null,
            currentIndex: 0,
            total: holdings.length,
            attempt: 0,
            maxAttempts: AI_STEP_MAX_ATTEMPTS,
            message: '总览已完成，开始逐股复盘…',
          }),
        );
        logger.info(`AI总览复盘完成: reviewId=${reviewId}`);
      }

      // ---------- 步骤 1..N：逐股串行（已有 aiAnalysis 则跳过） ----------
      const summaryHint = typeof overallAnalysis === 'string'
        ? overallAnalysis.slice(0, 200)
        : JSON.stringify(summary || {}).slice(0, 200);

      // 启用战法清单（AI 战法维度唯一事实来源：strategies 表；一次拉取，逐股复用）
      const enabledStrategyMetas = await strategyIndicatorService.getEnabledStrategyMetas(userId);

      // 先收集待复盘项（跳过已有 aiAnalysis 的续跑项），并一次性补齐 usedAiModes 快照。
      // 关态串行路径与开态 batch 扇出共用这份 pending，保证「哪些股要跑」的判定只有一处。
      // 当天 15:00 后已成功检查过的股票：复用结果，跳过重复 LLM；手动“重新生成”传 force=true 时忽略
      const reviewLatestMap = opts?.force
        ? new Map<string, StockCheckLatestRow>()
        : await getLatestMap(userId, 'REVIEW_STOCK', holdings.map((h) => h.stockCode));
      let reusedStockCount = 0;
      const pending: Array<{ index: number; h: AiHoldingRow; type: string; typeMode: any }> = [];
      for (let i = 0; i < holdings.length; i++) {
        const h = holdings[i];
        const code = String(h.stockCode || '');
        if (!code || !h.id) continue;

        // 按证券类型选择 智能体（未配置类型模式时回退股票模式），并记录实际使用模式快照
        const type = classifySecurityType(code, h.stockName);
        const typeMode = modesByType[type] || modesByType.STOCK || mode;
        const usedIdx = usedAiModes.findIndex((u) => u.type === type);
        if (usedIdx >= 0) {
          usedAiModes[usedIdx] = { type, id: typeMode.id, modeName: typeMode.modeName };
        } else {
          usedAiModes.push({ type, id: typeMode.id, modeName: typeMode.modeName });
        }

        // 续跑：已有个股 AI 分析则跳过（必要时补齐 stocks 供前端展示）
        if (h.aiAnalysis && String(h.aiAnalysis).trim()) {
          if (!stocks.some((s) => String(s?.code) === code)) {
            stocks.push({
              code,
              name: h.stockName,
              assessment: h.aiAnalysis,
              advice: h.aiSuggestion ?? null,
            });
          }
          continue;
        }

        // 当天最新复用：写回当前复盘（新复盘也能看到结果），不再进入 pending
        const latestRow = reviewLatestMap.get(code);
        const reusable = parseReusableResult(latestRow);
        if (!opts?.force && latestRow && isCheckFreshForNow(latestRow.validDate) && reusable) {
          await this.applyReusedReviewStock(h, reusable);
          const reusedIdx = stocks.findIndex((s) => String(s?.code) === code);
          if (reusedIdx >= 0) stocks[reusedIdx] = reusable;
          else stocks.push(reusable);
          reusedStockCount += 1;
          continue;
        }

        pending.push({ index: i, h, type, typeMode });
      }
      if (reusedStockCount > 0) {
        logger.info(
          `[ai-review] 复用当天逐股结果: reviewId=${reviewId}, 复用${reusedStockCount}只, 待复盘${pending.length}只`,
        );
      }

      // 单项失败记录（结构化 aiOutcome）；无失败时不写入结果，保持结构键一致
      const stockFailures: any[] = [];

      // M3 第 2 条：逐股复盘全量走 batch 工作流（review_stock_v1），失败直接报错
      const wfResults = pending.length
        ? await this.runStockReviewViaWorkflow({
          userId,
          reviewId,
          pending,
          model,
          enabledStrategyMetas,
          summaryHint,
          tradeDateHint,
          stockEventMap,
        })
        : [];

      {
        const pendingByIndex = new Map(pending.map((p) => [p.index, p]));
        for (const r of wfResults) {
          const p = pendingByIndex.get(r.index);
          if (!p) continue;
          const code = String(p.h.stockCode || '');
          if (r.ok && r.matched) {
            const idx = stocks.findIndex((s) => String(s?.code) === code);
            if (idx >= 0) stocks[idx] = r.matched;
            else stocks.push(r.matched);
            await this.persistAiReviewResult(
              userId,
              reviewId,
              buildResult({
                phase: 'stock',
                currentCode: code,
                currentIndex: p.index + 1,
                total: holdings.length,
                attempt: 0,
                maxAttempts: AI_STEP_MAX_ATTEMPTS,
                message: `已完成 ${code}（${p.index + 1}/${holdings.length}）`,
              }),
            );
            continue;
          }
          const failure = (r.failure && r.failure.status === 'FAILED')
            ? r.failure
            : {
              status: 'FAILED' as const,
              category: 'LLM_CALL' as const,
              errorCode: null,
              message: '逐股复盘失败',
            };
          stockFailures.push({ code, aiOutcome: failure });
          await this.persistAiReviewResult(
            userId,
            reviewId,
            buildResult({
              phase: 'stock',
              currentCode: code,
              currentIndex: p.index + 1,
              total: holdings.length,
              attempt: 0,
              maxAttempts: AI_STEP_MAX_ATTEMPTS,
              message: `跳过 ${code}（${failure.category}：${failure.message}）`,
            }),
          );
        }
      }

      const finalResult: Record<string, any> = buildResult({
        phase: 'done',
        currentCode: null,
        currentIndex: holdings.length,
        total: holdings.length,
        attempt: 0,
        maxAttempts: AI_STEP_MAX_ATTEMPTS,
        message: stockFailures.length
          ? `AI复盘完成（${stockFailures.length} 项失败）`
          : 'AI复盘全部完成',
      });
      // 仅在确有失败时写入该字段，避免成功路径的结构键与关态产生差异
      if (stockFailures.length) {
        finalResult.stockFailures = stockFailures;
      }
      // 用权威持仓 + 逐股 AI 结果重算 summary 数值（覆盖大模型占位 0）
      const authoritativeFinal = await this.buildAuthoritativeAiSummary(
        userId,
        holdings,
        tradeDateHint,
        stocks,
      );
      if (finalResult.summary && typeof finalResult.summary === 'object') {
        finalResult.summary = this.mergeAuthoritativeSummary(finalResult.summary, authoritativeFinal);
        const firstDate = stocks.find((s) => s.dataDate)?.dataDate;
        if (firstDate) finalResult.summary.date = firstDate;
        else if (tradeDateHint) finalResult.summary.date = tradeDateHint;
      } else {
        finalResult.summary = authoritativeFinal;
      }

      await this.persistAiReviewResult(userId, reviewId, finalResult);
      // 复盘 AI 完成后按「行情适合度 + 日期兜底」切换全系统主题色；失败只记日志，不影响复盘结果
      try {
        await reviewThemeService.applyFromSummary(finalResult.summary);
      } catch (themeError: any) {
        logger.warn(`复盘主题色更新失败(不阻断复盘): reviewId=${reviewId}, error=${themeError?.message || themeError}`);
      }
      logger.info(`AI复盘完成: reviewId=${reviewId}, 逐股 ${stocks.length}/${holdings.length}`);
      return finalResult;
    } catch (error: any) {
      const errMsg = error?.message || String(error);
      try {
        await this.persistAiReviewResult(
          userId,
          reviewId,
          buildResult({
            phase: 'failed',
            currentCode: null,
            currentIndex: stocks.length,
            total: holdings.length,
            attempt: AI_STEP_MAX_ATTEMPTS,
            maxAttempts: AI_STEP_MAX_ATTEMPTS,
            message: errMsg,
          }),
        );
      } catch (_) {
        /* 失败态落库失败不掩盖原错误 */
      }
      throw error;
    }
  }

  /**
   * 重新生成/续跑 AI 复盘
   * 默认续跑：跳过已有总览与已有 aiAnalysis 的股票
   * 异步执行：先落"总览进行中"进度（保留已有结果）后立即返回，
   * 前端轮询 aiReviewResult.progress 展示进度；失败态落库后可再次重试
   */
  async completeReview(userId: number, id: number, opts?: { force?: boolean }) {
    const review = await this.getReviewById(userId, id);
    if (!review) {
      throw new Error('复盘记录不存在');
    }
    const existing = (review.aiReviewResult && typeof review.aiReviewResult === 'object')
      ? (review.aiReviewResult as Record<string, any>)
      : {};
    await this.persistAiReviewResult(userId, id, {
      ...existing,
      progress: {
        phase: 'overall',
        currentCode: null,
        currentIndex: 0,
        total: (review.holdings || []).length,
        attempt: 0,
        maxAttempts: AI_STEP_MAX_ATTEMPTS,
        message: '正在进行 AI 总览复盘…',
      },
    });
    // fire-and-forget：runAiAnalysis 内部失败会落库 phase='failed' 供前端重试，这里仅记日志
    this.runAiAnalysis(userId, id, opts).catch((error: any) => {
      logger.warn(`续跑AI分析失败(后台): reviewId=${id}, error=${error.message}`);
    });
    return this.getReviewById(userId, id);
  }

  /**
   * 复盘逐股 batch 扇出（review_stock_v1）
   *
   * 全量走工作流；每项按输入下标给出成功（matched）或结构化失败（aiOutcome），
   * 业务回写（review_holdings / ma_diff / strategy_directions）已在本方法内完成。
   * 工作流整体失败直接抛错（fail_fast），不再回落串行 legacy 路径。
   *
   * 变量契约：
   *   - run 入参：items（逐项提示词等）+ summary + reviewDate；
   *   - 容器 rsBatch 输出 reviewStockResults（run 级变量），聚合节点用 inputs 读取；
   *   - 批内提示词节点用 inputs.prompt = item.prompt（iteration 作用域）。
   */
  private async runStockReviewViaWorkflow(params: {
    userId: number;
    reviewId: number;
    pending: Array<{ index: number; h: AiHoldingRow; type: string; typeMode: any }>;
    model: any;
    enabledStrategyMetas: EnabledStrategyMeta[];
    summaryHint: string;
    tradeDateHint: string;
    stockEventMap?: Map<string, ReviewEventItem[]>;
  }): Promise<Array<{ index: number; ok: boolean; matched?: any; failure?: AiOutcome }>> {
    const { userId, reviewId, pending, model, enabledStrategyMetas, summaryHint, tradeDateHint } = params;
    const stockEventMap = params.stockEventMap || new Map<string, ReviewEventItem[]>();

    const results: Array<{ index: number; ok: boolean; matched?: any; failure?: AiOutcome }> = [];
    const prepared: Array<{
      index: number;
      h: AiHoldingRow;
      type: string;
      indicator: { text: string; signals: StrategySignals | null };
      holderTrend: Awaited<ReturnType<typeof stockHolderService.getHolderTrend>> | null;
      item: Record<string, any>;
    }> = [];

    // prepare：与 legacy 同一 buildHoldingReviewPrompt，取数失败在扇出前标注 DATA_FETCH（不消耗 LLM）
    // 单请求四角色灰度按模式缓存判定，仅命中时逐股提示词才允许并强制 roleViews
    const roleViewsGateCache = new Map<number, boolean>();
    for (const p of pending) {
      const code = String(p.h.stockCode || '');
      try {
        const holderTrend = p.type === 'STOCK'
          ? await stockHolderService.getHolderTrend(code).catch(() => null)
          : null;
        const includeRoleViews = await this.resolveRoleViewsPromptGate(
          userId,
          Number(p.typeMode.id),
          roleViewsGateCache,
        );
        const { prompt, indicator } = await this.buildHoldingReviewPrompt({
          userId,
          reviewId,
          h: p.h,
          type: p.type,
          enabledStrategyMetas,
          summaryHint,
          tradeDateHint,
          holderTrend,
          screenedStockEvents: stockEventMap.get(String(p.h.stockCode || '')) || [],
          includeRoleViews,
        });
        prepared.push({
          index: p.index,
          h: p.h,
          type: p.type,
          indicator,
          holderTrend,
          item: {
            holdingId: p.h.id,
            code,
            name: p.h.stockName,
            type: p.type,
            // 按项指定模式：A股/ETF/可转债可能各用不同多角色模式，llm 节点用 modeFromItem 读取
            modeId: p.typeMode.id,
            modelId: model?.id ?? null,
            prompt,
          },
        });
      } catch (error: any) {
        results.push({
          index: p.index,
          ok: false,
          failure: buildFailureOutcome({
            category: 'DATA_FETCH',
            errorCode: 'PREPARE_FAILED',
            message: error?.message || '逐股复盘前置取数失败',
          }),
        });
      }
    }

    if (!prepared.length) return results;

    // 预检按真实底层调用次数：Σ 每项模式的 K（多角色 = 角色数 + 1）
    let expectedLlmCalls = 0;
    const factorCache = new Map<number, number>();
    for (const p of prepared) {
      const modeId = Number(p.item.modeId);
      if (!factorCache.has(modeId)) {
        const factor = await resolveModeLlmCallFactor(modeId);
        factorCache.set(modeId, factor.factor);
      }
      expectedLlmCalls += factorCache.get(modeId)!;
    }

    let outcome: WorkflowRunOutcome | null = null;
    let thrown: any = null;
    try {
      outcome = await runWorkflow({
        workflowKey: REVIEW_STOCK_WORKFLOW_KEY,
        userId,
        triggerType: 'API',
        input: {
          items: prepared.map((p) => p.item),
          summary: summaryHint,
          reviewDate: tradeDateHint,
        },
        expectedLlmCalls,
        bizKey: `review_stock:${reviewId}`,
      });
    } catch (error: any) {
      thrown = error;
      logger.warn(`[ai-workflow] 复盘逐股工作流异常: reviewId=${reviewId}, error=${error?.message || error}`);
    }

    const aggregate = (outcome?.output ?? null) as Record<string, any> | null;
    if ((outcome?.status === 'SUCCESS' || outcome?.status === 'PARTIAL') && aggregate) {
      const outItems = Array.isArray(aggregate.items) ? aggregate.items : [];
      const preparedByHolding = new Map(prepared.map((p) => [String(p.item.holdingId), p]));
      for (const out of outItems) {
        const p = preparedByHolding.get(String(out?.holdingId ?? ''));
        if (!p) continue;
        if (!out?.ok) {
          results.push({
            index: p.index,
            ok: false,
            failure: buildFailureOutcome({
              category: out?.error?.category || 'LLM_CALL',
              errorCode: out?.error?.errorCode ?? null,
              message: out?.error?.message || '逐股复盘失败',
            }),
          });
          continue;
        }
        try {
          // LLM 结果落地与 legacy 同一 apply/finalize：战法权威回写 + 行情覆盖 + review_holdings
          const matched = await this.applyHoldingReviewOutcome({
            userId,
            h: p.h,
            type: p.type,
            tradeDateHint,
            enabledStrategyMetas,
            indicator: p.indicator,
            parseResult: out.data,
          });
          const finalMatched = await this.finalizeHoldingReviewOutcome({
            h: p.h,
            type: p.type,
            tradeDateHint,
            parseResult: { ...(out.data || {}), stocks: [matched] },
            holderTrend: p.holderTrend,
          });
          results.push({ index: p.index, ok: true, matched: finalMatched });
          // 成功才登记「当天最新检查」：失败不写，保证可重试
          await markSuccess({
            userId,
            scene: 'REVIEW_STOCK',
            stockCode: p.h.stockCode,
            result: finalMatched,
            runId: outcome?.runId ?? null,
          });
        } catch (error: any) {
          results.push({
            index: p.index,
            ok: false,
            failure: buildFailureOutcome({
              category: 'LLM_CALL',
              errorCode: 'APPLY_FAILED',
              message: error?.message || '逐股复盘结果落地失败',
            }),
          });
        }
      }
      return results;
    }

    // 失败：fail_fast 直接抛错，不再回落 legacy 串行路径
    const errorMessage = outcome?.errorMessage ?? String(thrown?.message || '复盘逐股工作流执行失败');
    const blocked = Boolean(outcome?.fallbackBlocked)
      || String(thrown?.errorCode || '') === 'QUOTA_PREFLIGHT_EXCEEDED';
    const error: any = thrown || new Error(`[${outcome?.fallbackBlocked || 'workflow'}] ${errorMessage}`);
    const rawCode = String((thrown as any)?.errorCode || '');
    error.category = blocked
      ? 'QUOTA_BLOCKED'
      : (rawCode.includes('INVALID_DEFINITION') || rawCode.includes('HANDLER_NOT_REGISTERED')
        ? 'INVALID_DEFINITION'
        : 'LLM_CALL');
    throw error;
  }

  /**
   * 拼装单只标的复盘提示词（review_stock_v1 工作流 prepare 阶段使用）
   *
   * 多来源数据全部在这里汇总：总览摘要、持仓行、权威技术指标、事件、上次复盘、
   * 大盘环境、板块涨幅榜、个股板块归属、筹码概览。工作流只透传本函数产物。
   */
  private async buildHoldingReviewPrompt(params: {
    userId: number;
    reviewId: number;
    h: AiHoldingRow;
    type: string;
    enabledStrategyMetas: EnabledStrategyMeta[];
    summaryHint: string;
    tradeDateHint: string;
    holderTrend: Awaited<ReturnType<typeof stockHolderService.getHolderTrend>> | null;
    screenedStockEvents?: ReviewEventItem[];
    /** 单请求四角色灰度命中：stocks[0] 允许并强制输出 roleViews（下游 DTO 字段） */
    includeRoleViews?: boolean;
  }): Promise<{ prompt: string; indicator: { text: string; signals: StrategySignals | null } }> {
    const { userId, reviewId, h, type, enabledStrategyMetas, summaryHint, tradeDateHint, holderTrend } = params;
    const code = String(h.stockCode || '');
    const strategyKeyList = enabledStrategyMetas.map((s) => s.strategyKey).join('|');

    // 关联事件分析上下文（当前标的，使用复盘统一筛选后的纳入事件）
    const stockEventsContext = investmentEventReviewService.formatStockEventContextBlock(params.screenedStockEvents || []);
    // 技术指标权威快照（功能维度 + 战法维度，先获取日K再计算后注入，禁止模型编造指标）
    const indicator = await this.buildIndicatorAuthorityBlock(code, userId, h, enabledStrategyMetas);
    const indicatorBlock = indicator.text;

    const prompt = [
      `【任务】仅复盘单只标的 ${code}（${h.stockName}）。`,
      `【证券类型】${SECURITY_TYPE_LABEL[type]}（${type}）`,
      `【关注点】${SECURITY_TYPE_FOCUS[type]}`,
      '【输出】JSON 顶层含 stocks 数组，且 stocks 有且仅有 1 项对应该标的。',
      params.includeRoleViews
        ? 'stocks[0] 字段仅限：code,name,assessment,advice,suggest,reason,dangerLevel,price,changePct,dataDate,indicatorAnalysis,strategyAnalysis,roleViews。'
        : 'stocks[0] 字段仅限：code,name,assessment,advice,suggest,reason,dangerLevel,price,changePct,dataDate,indicatorAnalysis,strategyAnalysis。',
      params.includeRoleViews
        ? 'roleViews 为对象，必须含 short、long、industry、volume 四个键（依次为短中期/长期/行业板块/量能资金观点），每条≤80字，必须真正不同。'
        : '',
      'indicatorAnalysis 为数组：6 个功能维度对象，每项 { "dimension": "<固定键>", "analysis": "<≤50字白话>" }；dimension 仅限固定键 trend|support|reversal|volatility|volume|divergence（含义与对应指标见下方「指标维度说明」）；仅基于输入权威技术指标快照判断，某维度快照不可用时该项 analysis 输出 null，禁止编造。该规则优先级高于系统提示词中的表达规则；禁止输出「暂无权威XX数据」「暂无法确认」等占位文案，快照可用时必须基于数值判断。',
      // 战法维度动态：数量与键清单由「战法管理」启用战法驱动；无启用战法时整段剔除
      enabledStrategyMetas.length
        ? `strategyAnalysis 为数组：${enabledStrategyMetas.length} 个战法维度对象，每项 { "dimension": "<固定键>", "analysis": "<≤50字白话>" }（统一信号契约，signal 与 values 字段由服务端回填，你无需输出）；dimension 仅限固定键 ${strategyKeyList}（含义见下方「战法维度说明」）；仅基于输入【战法维度权威快照】判断，快照缺失或数值缺失时该项 analysis 输出 null；数值（警戒/撤离价、MA3/MA8）由服务端权威回写，AI 禁止编造。该规则优先级高于系统提示词中的表达规则；禁止输出「暂无权威XX数据」「暂无法确认」等占位文案。`
        : '',
      'assessment/advice/reason 各不超过 80 字；禁止编造行情数字。',
      `【总览摘要】${summaryHint || '无'}`,
      '【权威行情｜代码 | 名称 | 数量 | 成本价 | 现价】',
      this.buildHoldingAuthorityLine(h),
      tradeDateHint ? `复盘交易日=${tradeDateHint}` : '',
      // 筹码概览块（仅 A 股；ETF/CB 无数据源不注入）
      type === 'STOCK'
        ? stockHolderService.buildChipContextBlock(holderTrend)
        : '',
      stockEventsContext,
      // 该股相关备忘（命中本股代码或全局备忘；行业级备忘已在总览层覆盖）
      await this.buildStockMemoContext(userId, code, tradeDateHint),
      // 上次复盘对照（有历史记录才生成；要求 AI 先评估上次建议兑现情况，再做本次判断）
      await this.buildPreviousReviewContext(userId, code, reviewId, h.latestPrice),
      // 大盘环境（所有证券类型注入；getOrRefresh 自带新鲜度控制，逐股复用同一份快照不重复请求）
      await this.buildMarketContextBlock(),
      // 今日板块涨幅榜（精简版；无热点快照返回 null 自动跳过，不注入占位文案）
      hotspotSnapshotService.buildTodaySectorRankCompact() ?? '',
      // 个股板块归属（仅 A 股；ETF/可转债无板块概念，跳过）
      type === 'STOCK' ? await this.buildStockSectorContext(code) : '',
      FUNCTIONAL_DIMENSION_HINT,
      strategyIndicatorService.buildStrategyDimHint(enabledStrategyMetas),
      indicatorBlock || '【权威技术指标快照】暂不可用（日K数据缺失或窗口不足），indicatorAnalysis 各维度 analysis 请输出 null。',
    ].filter(Boolean).join('\n');

    return { prompt, indicator };
  }

  /**
   * 逐股备忘上下文：只取命中该股代码的备忘（+ 无标的的全局备忘）。
   * 行业级备忘在总览层统一注入，逐股不重复，避免提示词膨胀。
   * 失败不阻断逐股复盘，返回空串。
   */
  private async buildStockMemoContext(userId: number, code: string, tradeDateHint: string): Promise<string> {
    try {
      const stockMemos = await memosService.listRelevantForReview(userId, {
        reviewDate: tradeDateHint || toDateStr(new Date()),
        stockCodes: [code],
        industries: [],
        limit: 5,
      });
      return buildMemoContextBlock(stockMemos);
    } catch (error: any) {
      logger.warn(`[review-memo] 逐股读取相关备忘失败（不阻断）: code=${code}, ${error?.message || error}`);
      return '';
    }
  }

  /**
   * 单只标的 LLM 结果落地（命中项对齐 + 战法权威回写 + 占位清洗）
   *
   * legacy 在重试闭包内调用、工作流在逐项结果回放时调用，两路口径一致；
   * 校验失败直接抛错，由调用方决定是重试（legacy）还是标记单项失败（工作流）。
   */
  private async applyHoldingReviewOutcome(params: {
    userId: number;
    h: AiHoldingRow;
    type: string;
    tradeDateHint: string;
    enabledStrategyMetas: EnabledStrategyMeta[];
    indicator: { text: string; signals: StrategySignals | null };
    parseResult: any;
  }): Promise<any> {
    const { userId, h, type, tradeDateHint, enabledStrategyMetas, indicator, parseResult } = params;
    const code = String(h.stockCode || '');
    const list = Array.isArray(parseResult?.stocks) ? parseResult.stocks : [];
    const matched = list.find((s: any) => String(s?.code) === code) || list[0];
    if (!matched) {
      throw new Error(`个股结果缺少 stocks 项（期望 ${code}）`);
    }
    // 强制对齐代码，避免模型写错 code
    matched.code = code;
    if (!matched.name) matched.name = (h as any).stockName;
    // 权威回写战法维度数值（AI 只负责 analysis 白话，数值一律以后端为准）
    if (indicator.signals) {
      const sig = indicator.signals;
      const enabledKeys = new Set(enabledStrategyMetas.map((s) => s.strategyKey));
      // 持久化 MA3/MA8 相差值历史，并计算「较昨日放大/缩小」（38战法启用时才持久化；best-effort，失败不阻塞）
      if (enabledKeys.has('ma3ma8')) {
        await strategyIndicatorService.persistMaDiffHistory(userId, code, (h as any).stockName, tradeDateHint, sig);
      }
      const src = Array.isArray(matched.strategyAnalysis) ? matched.strategyAnalysis : [];
      const analysisOf = (dim: string) => {
        const it = (src as any[]).find((x) => x?.dimension === dim);
        return it && typeof it.analysis === 'string' && it.analysis.trim() ? it.analysis : null;
      };
      // 按统一信号契约回写（共享服务）：strategyAnalysis 每项 = { dimension, analysis, signal, values }
      matched.strategyAnalysis = strategyIndicatorService.buildStrategyAnalysis(enabledStrategyMetas, sig, analysisOf);
      // 战法方向落库（每股×每战法最新一条，供个股详情/首页多空模块复用；best-effort）
      // 注：原仅批量逐股路径落库，合并到 core 后手动单股路径同样落库，两路口径统一
      await strategyIndicatorService.persistStrategyDirections(
        userId,
        code,
        (h as any).stockName,
        enabledStrategyMetas,
        sig,
        tradeDateHint || null,
      );
    }
    // 占位文案清洗兜底：无信息量文案一律转 null 再落库
    this.sanitizeAiAnalysisFields(matched);
    return matched;
  }

  /**
   * 单只标的最终回写（行情权威覆盖 → 股东户数/两融 → review_holdings 落库）
   * legacy 在重试循环结束后调用；工作流在逐项成功结果回放时调用。
   */
  private async finalizeHoldingReviewOutcome(params: {
    h: AiHoldingRow;
    type: string;
    tradeDateHint: string;
    parseResult: any;
    holderTrend: Awaited<ReturnType<typeof stockHolderService.getHolderTrend>> | null;
  }): Promise<any> {
    const { h, type, tradeDateHint, parseResult, holderTrend } = params;
    const code = String(h.stockCode || '');
    await this.applyAuthoritativeQuotesToAiResult(parseResult, [h], tradeDateHint);
    const matched = parseResult.stocks[0];

    // 权威快照回写：股东户数 + 融资融券（仅 A 股，ETF/CB 无对应数据源；失败/缺失为 null，不阻断）
    if (type === 'STOCK') {
      // 股东户数复用 AI 调用前已拉取的筹码趋势（避免重复请求）；两融仍按需拉取
      const holder = holderTrend?.latest ?? null;
      const margin = await stockMarginService.getMarginInfo(code, (h as any).stockName).catch(() => null);
      if (holder) {
        matched.holderNum = holder.holderNum;
        matched.holderNumChange = holder.changeNum;
        matched.holderNumRatio = holder.changeRatio;
        matched.holderDataDate = holder.endDate;
      }
      if (margin) {
        matched.marginBalance = margin.marginBalance;
        matched.marginBalanceChangePct = margin.marginBalanceChangePct;
        matched.marginBuy = margin.marginBuy;
        matched.shortBalance = margin.shortBalance;
        matched.marginDataDate = margin.dataDate;
      }
    }

    // 立刻写入该股 AI 字段
    const db = getDb();
    await db
      .update(reviewHoldings)
      .set({
        aiAnalysis: matched.assessment ?? null,
        aiSuggestion: matched.advice ?? null,
        updatedAt: new Date(),
      })
      .where(eq(reviewHoldings.id, h.id));

    h.aiAnalysis = matched.assessment ?? null;
    h.aiSuggestion = matched.advice ?? null;

    return matched;
  }

  /**
   * 复用当天逐股结果：把快照写回当前复盘的 review_holdings（只回填 AI 字段）。
   * 新复盘也能看到当天已有结论，避免“跳过但页面空白”。
   */
  private async applyReusedReviewStock(h: AiHoldingRow, matched: any): Promise<void> {
    const db = getDb();
    await db
      .update(reviewHoldings)
      .set({
        aiAnalysis: matched?.assessment ?? null,
        aiSuggestion: matched?.advice ?? null,
        updatedAt: new Date(),
      })
      .where(eq(reviewHoldings.id, h.id));
    h.aiAnalysis = matched?.assessment ?? null;
    h.aiSuggestion = matched?.advice ?? null;
  }

  /**
   * 单只个股手动 AI 分析（同步等待，前端按钮 loading）
   * 仅重算目标持股：先生成该股 AI 分析并写回 review_holdings，
   * 再 upsert 到 aiReviewResult.stocks（保留原 summary/overallAnalysis/eventReview/suggestions/usedAiModes/progress），
   * 最后返回完整复盘详情供前端合并刷新。
   */
  async runSingleHoldingAi(userId: number, reviewId: number, holdingId: number, opts?: { force?: boolean }) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) {
      throw new Error('复盘记录不存在');
    }

    // 按证券类型预解析 智能体：单股按类型选择，未配置时回退股票模式
    const modesByType = {
      STOCK: await this.resolveAiReviewModeByType('STOCK', { requireEnabled: true }),
      ETF: await this.resolveAiReviewModeByType('ETF', { requireEnabled: true }),
      CB: await this.resolveAiReviewModeByType('CB', { requireEnabled: true }),
    };
    const mode = modesByType.STOCK;
    if (!mode) {
      throw new Error('未配置复盘智能体，请先在常用设置中选择启用中的智能体');
    }
    const model = await aiModelService.getDefaultEnabled();
    if (!model) {
      throw new Error('未配置可用的AI模型，请先在AI模型页配置');
    }

    const tradeDateHint = toDateStr(review.reviewTime);
    const holdings = this.sortHoldingsForAi<AiHoldingRow>((review.holdings || []) as AiHoldingRow[]);
    const h = holdings.find((x) => Number(x.id) === Number(holdingId));
    if (!h || !h.id || !h.stockCode) {
      throw new Error('该持股不存在或不属于当前复盘');
    }

    const existing = (review.aiReviewResult && typeof review.aiReviewResult === 'object')
      ? (review.aiReviewResult as Record<string, any>)
      : {};
    const summaryHint = typeof existing.overallAnalysis === 'string'
      ? existing.overallAnalysis.slice(0, 200)
      : JSON.stringify(existing.summary || {}).slice(0, 200);

    // 启用战法清单（AI 战法维度唯一事实来源：strategies 表）
    const enabledStrategyMetas = await strategyIndicatorService.getEnabledStrategyMetas(userId);
    const type = classifySecurityType(String(h.stockCode || ''), h.stockName);
    const typeMode = modesByType[type] || modesByType.STOCK || mode;

    // 当天 15:00 后已成功检查过：复用快照直接写回，不再调用 LLM（手动“重新分析”传 force=true 时忽略）
    let matched: any = null;
    if (!opts?.force) {
      const latestMap = await getLatestMap(userId, 'REVIEW_STOCK', [h.stockCode]);
      const latestRow = latestMap.get(String(h.stockCode));
      const reusable = parseReusableResult(latestRow);
      if (latestRow && isCheckFreshForNow(latestRow.validDate) && reusable) {
        await this.applyReusedReviewStock(h, reusable);
        matched = reusable;
        logger.info(`[ai-review] 单股复用当天结果: reviewId=${reviewId}, code=${h.stockCode}`);
      }
    }

    if (!matched) {
      // 单股 AI 分析同样走 review_stock_v1（单元素扇出），不再直连大模型
      const stockEvents = await investmentEventReviewService
        .getStockEventsForReview(userId, reviewId, String(h.stockCode || ''), 'AS_OF')
        .catch(() => []);
      const singleStockEventMap = new Map<string, ReviewEventItem[]>();
      singleStockEventMap.set(String(h.stockCode || ''), stockEvents);
      const results = await this.runStockReviewViaWorkflow({
        userId,
        reviewId,
        pending: [{ index: 0, h, type, typeMode }],
        model,
        enabledStrategyMetas,
        summaryHint,
        tradeDateHint,
        stockEventMap: singleStockEventMap,
      });
      const hit = results[0];
      if (!hit || !hit.ok || !hit.matched) {
        const failure = hit?.failure && hit.failure.status === 'FAILED' ? hit.failure : null;
        throw new Error(failure?.message || '单股 AI 分析失败');
      }
      matched = hit.matched;
    }
    const code = String(h.stockCode);

    // upsert aiReviewResult.stocks（同 code 覆盖，供前端 buildCurrentAiAssessment 匹配展示）
    const stocks = Array.isArray(existing.stocks) ? [...existing.stocks] : [];
    const idx = stocks.findIndex((s) => String(s?.code) === code);
    if (idx >= 0) stocks[idx] = matched;
    else stocks.push(matched);
    await this.persistAiReviewResult(userId, reviewId, { ...existing, stocks });

    return this.getReviewById(userId, reviewId);
  }

  /**
   * 保存单股 AI 分析结果到复盘记录（aiReviewResult.stocks 按 code upsert）
   * 通用 AI 分析由前端统一走测评接口 ai-query（只读查询），本方法仅负责把解析后的
   * 结构化结果写回复盘，供复盘详情页 / buildCurrentAiAssessment 继续展示，不重复执行 AI。
   * @param holdingId 复盘持股明细 ID（校验归属）
   * @param stock 前端解析出的统一评估结构（需含 code）
   */
  async saveHoldingAiResult(
    userId: number,
    reviewId: number,
    holdingId: number,
    stock: Record<string, any>,
  ) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) {
      throw new Error('复盘记录不存在');
    }
    const code = String(stock?.code || '').trim();
    if (!code) {
      throw new Error('AI 结果缺少股票代码，无法保存');
    }
    const owned = await this.verifyHoldingOwnership(userId, holdingId);
    if (!owned) {
      throw new Error('持股记录不存在');
    }
    const existing = (review.aiReviewResult && typeof review.aiReviewResult === 'object')
      ? (review.aiReviewResult as Record<string, any>)
      : {};
    // 按 code upsert 到 stocks（同 code 覆盖，供前端 buildCurrentAiAssessment 匹配展示）
    const stocks = Array.isArray(existing.stocks) ? [...existing.stocks] : [];
    const idx = stocks.findIndex((s) => String(s?.code) === code);
    if (idx >= 0) {
      // 单股测评结果可能不含功能维度（indicatorAnalysis），整体覆盖会让已有表格消失；
      // 新结果缺失时保留历史值，避免重跑一次 AI 分析造成数据回退
      const prev = stocks[idx];
      stocks[idx] = !Array.isArray(stock.indicatorAnalysis) && Array.isArray(prev?.indicatorAnalysis)
        ? { ...stock, indicatorAnalysis: prev.indicatorAnalysis }
        : stock;
    } else {
      stocks.push(stock);
    }
    await this.persistAiReviewResult(userId, reviewId, { ...existing, stocks });

    return this.getReviewById(userId, reviewId);
  }

  /**
   * 保存单只持股的个人复盘笔记（默认标记状态为 DRAFT；staged=true 时只落库不改状态）
   * 仅在笔记非空时标记为 DRAFT，避免空笔记被误判为已复盘
   * @param holdingId 复盘持股明细 ID
   * @param personalNote 个人复盘笔记
   * @param metrics 风控指标快照（gridTier / warningPrice / withdrawalPrice / 指标状态 / 股票来源 + 渠道商 3 字段），从 stock_pool 实时数据固化
   * @param staged 暂存模式：只落库不改复盘状态（个人复盘「暂存」按钮使用，进度仍保持未复盘）
   */
  async saveHoldingReview(
    userId: number,
    holdingId: number,
    personalNote: string,
    metrics?: {
      gridTier?: string;
      warningPrice?: number;
      withdrawalPrice?: number;
      dkStatus?: string;
      bollStatus?: string;
      skdjStatus?: string;
      macdStatus?: string;
      volumeStatus?: string;
      stockSource?: string;
      channelBuyRange?: string;
      channelStopLossRange?: string;
      channelPosition?: string;
    },
    staged = false
  ) {
    const db = getDb();
    const note = personalNote?.trim() || '';

    // 仅在笔记非空时标记为 DRAFT，避免空笔记被误判为已复盘；
    // staged=true（暂存）时只落库不改状态，「下一只」跳过逻辑与进度条不受影响
    const updateData: Record<string, any> = {
      personalNote: note,
      updatedAt: new Date(),
    };
    if (note && !staged) {
      updateData.personalReviewStatus = 'DRAFT';
    }

    // 固化风控指标到 review_holdings（从 stock_pool 实时数据快照）
    if (metrics) {
      if (metrics.gridTier !== undefined) updateData.gridTier = metrics.gridTier;
      if (metrics.warningPrice !== undefined) updateData.warningPrice = metrics.warningPrice?.toString() ?? null;
      if (metrics.withdrawalPrice !== undefined) updateData.withdrawalPrice = metrics.withdrawalPrice?.toString() ?? null;
      // DK状态固化（从 stock_pool 实时数据快照）
      if (metrics.dkStatus !== undefined) updateData.dkStatus = metrics.dkStatus || null;
      // BOLL指标固化（从 stock_pool 实时数据快照）
      if (metrics.bollStatus !== undefined) updateData.bollStatus = metrics.bollStatus || null;
      // SKDJ指标固化（从 stock_pool 实时数据快照）
      if (metrics.skdjStatus !== undefined) updateData.skdjStatus = metrics.skdjStatus || null;
      // MACD指标固化（从 stock_pool 实时数据快照）
      if (metrics.macdStatus !== undefined) updateData.macdStatus = metrics.macdStatus || null;
      // 量能状态固化（从 stock_pool 实时数据快照）
      if (metrics.volumeStatus !== undefined) updateData.volumeStatus = metrics.volumeStatus || null;
      // 股票来源 + 渠道商 3 字段固化（个人复盘保存时以本次配置值为准，不再被后续 stock_pool 变化修改）
      if (metrics.stockSource !== undefined) updateData.stockSource = metrics.stockSource || null;
      if (metrics.channelBuyRange !== undefined) updateData.channelBuyRange = metrics.channelBuyRange || null;
      if (metrics.channelStopLossRange !== undefined) updateData.channelStopLossRange = metrics.channelStopLossRange || null;
      if (metrics.channelPosition !== undefined) updateData.channelPosition = metrics.channelPosition || null;
    }

    const owned = await this.verifyHoldingOwnership(userId, holdingId);
    if (!owned) {
      throw new Error('持股记录不存在');
    }

    await db
      .update(reviewHoldings)
      .set(updateData)
      .where(eq(reviewHoldings.id, holdingId));

    const result = await db
      .select()
      .from(reviewHoldings)
      .where(eq(reviewHoldings.id, holdingId))
      .limit(1);

    if (!result[0]) {
      throw new Error('持股记录不存在');
    }

    logger.info(`持股复盘已保存: holdingId=${holdingId}, status=${staged ? 'KEEP(暂存)' : note ? 'DRAFT' : 'NULL'}, hasMetrics=${!!metrics}`);
    return result[0];
  }

  /**
   * 批量完成所有持股复盘
   * 校验每只持股的 personalNote 不为空，然后将所有 DRAFT → COMPLETED
   */
  async batchCompleteHoldings(userId: number, reviewId: number) {
    const db = getDb();
    const review = await this.getReviewById(userId, reviewId);
    if (!review) {
      throw new Error('复盘记录不存在');
    }

    const draftHoldings = (review.holdings || []).filter(
      h => h.personalReviewStatus === 'DRAFT'
    );

    if (draftHoldings.length === 0) {
      throw new Error('没有待完成的持股复盘记录');
    }

    // 校验：检查每只 DRAFT 持股的 personalNote 是否有内容
    const emptyNoteHoldings = draftHoldings.filter(
      h => !h.personalNote || !h.personalNote.trim()
    );
    if (emptyNoteHoldings.length > 0) {
      const names = emptyNoteHoldings.map(h => `${h.stockName}(${h.stockCode})`).join('、');
      throw new Error(`以下股票的复盘笔记为空，请先填写后再提交：${names}`);
    }

    // 门禁1：AI 复盘必须先跑完。running 拒绝；failed 将复盘置 FAILED 并拒绝（原逻辑不看 AI 结果直接置 COMPLETED，状态与事实矛盾）
    const aiPhase = (review as any).aiReviewResult?.progress?.phase as string | undefined;
    if (aiPhase === 'overall' || aiPhase === 'stock') {
      throw new Error('AI 复盘仍在进行中，请等待完成后再提交');
    }
    if (aiPhase === 'failed') {
      await db
        .update(reviewRecords)
        .set({ status: 'FAILED', updatedAt: new Date() })
        .where(and(eq(reviewRecords.id, reviewId), isNull(reviewRecords.deletedAt)));
      throw new Error('AI 复盘已失败，请先在详情页重新生成 AI 分析后再提交');
    }

    // 门禁2：关注股购入检查必须已人工确认（渠道商持仓检查仅展示 AI 分析，不再作为完成复盘门禁）
    await this.assertWatchlistPurchaseCheckConfirmed(userId, reviewId, review);

    // 批量更新 DRAFT → COMPLETED
    const holdingIds = draftHoldings.map(h => h.id).filter(Boolean) as number[];
    for (const id of holdingIds) {
      await db
        .update(reviewHoldings)
        .set({
          personalReviewStatus: 'COMPLETED',
          updatedAt: new Date(),
        })
        .where(eq(reviewHoldings.id, id));
    }

    // 更新 review_records 状态为 COMPLETED（AI 复盘已在创建时先行完成，个人复盘完成后全流程结束）
    await db
      .update(reviewRecords)
      .set({
        status: 'COMPLETED',
        updatedAt: new Date(),
      })
      .where(and(eq(reviewRecords.id, reviewId), isNull(reviewRecords.deletedAt)));

    logger.info(`持股复盘批量完成: reviewId=${reviewId}, 共 ${holdingIds.length} 只`);

    // 个人复盘第5环节：完成后触发主动ETF采集（先落 RUNNING 再后台跑，避免前端立刻读取时重复触发）
    try {
      await activeEtfService.startReview(userId, reviewId);
    } catch (error: any) {
      logger.warn(`主动ETF采集触发失败(后台): reviewId=${reviewId}, error=${error?.message || error}`);
    }

    return this.getReviewById(userId, reviewId);
  }

  // ---------- 关注股购入检查 ----------

  private nowIso() {
    return new Date().toISOString();
  }

  private asPurchaseCheck(raw: unknown): WatchlistPurchaseCheck | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, any>;
    if (!Array.isArray(obj.items)) return null;
    // todayClearedReminders 不持久化到 DB，这里仅兼容解析但会在调用方动态重算覆盖
    return {
      status: (obj.status as WatchlistPurchaseCheckStatus) || 'PENDING',
      updatedAt: String(obj.updatedAt || ''),
      items: obj.items as WatchlistPurchaseCheckItem[],
      // 致命错误标记：兼容旧记录（字段缺失 → undefined）
      aiFatalError: obj.aiFatalError && typeof obj.aiFatalError === 'object'
        ? {
          category: String(obj.aiFatalError.category || 'LLM_CALL') as WatchlistPurchaseAiFatalError['category'],
          errorCode: obj.aiFatalError.errorCode != null ? String(obj.aiFatalError.errorCode) : null,
          message: String(obj.aiFatalError.message || ''),
          occurredAt: String(obj.aiFatalError.occurredAt || ''),
        }
        : null,
      scoreApplied: obj.scoreApplied === true,
      scoredWatchlistIds: Array.isArray(obj.scoredWatchlistIds)
        ? (obj.scoredWatchlistIds as any[]).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
        : undefined,
      todayClearedReminders: Array.isArray(obj.todayClearedReminders)
        ? (obj.todayClearedReminders as string[])
        : undefined,
    };
  }

  /**
   * 动态生成今日清零提醒文案：
   *   扫描 cleared_holdings_history 中 closeDate 为今天且 userId 匹配、cleared_condition_types 非空的记录，
   *   按股票代码去重后生成中文提醒数组；返回空数组表示无今日清零事件。
   * 注意：提醒仅当天显示，第二天会自然消失（因为 closeDate 范围限定为今日 00:00:00 ~ 23:59:59）。
   */
  private async buildTodayClearedReminders(userId: number): Promise<string[]> {
    const db = getDb();
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    try {
      const rows = await db
        .select({
          stockCode: clearedHoldingsHistory.stockCode,
          stockName: clearedHoldingsHistory.stockName,
          clearedConditionTypes: clearedHoldingsHistory.clearedConditionTypes,
        })
        .from(clearedHoldingsHistory)
        .where(and(
          eq(clearedHoldingsHistory.userId, userId),
          sql`${clearedHoldingsHistory.closeDate} >= ${todayStart}`,
          sql`${clearedHoldingsHistory.closeDate} <= ${todayEnd}`,
          isNull(clearedHoldingsHistory.deletedAt),
        ))
        .orderBy(desc(clearedHoldingsHistory.createdAt));

      // 按 stockCode 去重，取最近一条的 cleared_condition_types
      const deduped = new Map<string, { stockName: string; types: string[] }>();
      for (const row of rows) {
        if (deduped.has(row.stockCode)) continue;
        // JSON 列兼容：既可能是 drizzle 自动 parse 的数组，也可能是写入时显式 JSON.stringify 的字符串
        let types: string[] = [];
        const rawTypes = row.clearedConditionTypes as unknown;
        if (Array.isArray(rawTypes)) {
          types = rawTypes.map(String).filter(Boolean);
        } else if (typeof rawTypes === 'string' && rawTypes.trim()) {
          try {
            const parsed = JSON.parse(rawTypes);
            if (Array.isArray(parsed)) types = parsed.map(String).filter(Boolean);
          } catch (_) { /* 非法 JSON 忽略 */ }
        }
        if (!types.length) continue; // 没有清条件交易的记录不生成提醒
        deduped.set(row.stockCode, { stockName: row.stockName || row.stockCode, types });
      }

      const reminders: string[] = [];
      for (const [code, info] of deduped.entries()) {
        reminders.push(
          `${code} ${info.stockName}：今日已清仓转入关注列表，条件交易（${info.types.join('、')}）已自动清空`
        );
      }
      return reminders;
    } catch (error: any) {
      logger.warn(`生成今日清零提醒失败(不阻断): userId=${userId}, error=${error.message}`);
      return [];
    }
  }

  /** 校验购入建议枚举 */
  private assertPurchaseSuggest(value: string | null | undefined, label: string): WatchlistPurchaseSuggest | '' {
    const s = String(value || '').trim();
    if (!s) return '';
    if (!(WATCHLIST_PURCHASE_SUGGEST_VALUES as readonly string[]).includes(s)) {
      throw new Error(`${label}须为：${WATCHLIST_PURCHASE_SUGGEST_VALUES.join(' / ')}`);
    }
    return s as WatchlistPurchaseSuggest;
  }

  /**
   * 从当前 WATCHING 关注股生成候选（排除本复盘已持仓）
   *
   * 趋势筛选：只保留 trend_flag=1 的关注股，避免对当天无趋势的股票逐只调用大模型。
   * 参数刷新采用「不阻塞本轮」策略：触发后立刻用现有快照生成候选，
   * 首次部署/新用户尚无任何参数快照时才退回全量，刷新完成后自动收窄。
   */
  private async buildWatchlistPurchaseCandidates(
    userId: number,
    review: { holdings?: Array<{ stockCode?: string | null }> },
  ): Promise<WatchlistPurchaseCheckItem[]> {
    const db = getDb();
    const holdingCodes = new Set(
      (review.holdings || [])
        .map((h) => String(h.stockCode || '').trim())
        .filter(Boolean),
    );

    // 交易日 15:00 后/首次使用时按需刷新；不阻塞候选生成，失败只记日志
    void watchlistParamRefreshService.refreshIfStale(userId).catch((error: any) => {
      logger.warn(`关注股候选生成前参数刷新失败: userId=${userId}, ${error?.message || error}`);
    });

    const paramMeta = await watchlistParamRefreshService.getParamMeta(userId).catch(() => null);
    // 有任意一次刷新记录后即启用趋势过滤；完全没有快照时退回全量，避免面板空放行
    const applyTrendFilter = Boolean(paramMeta?.refreshedAt);

    const conditions = [
      eq(watchlist.userId, userId),
      eq(watchlist.status, 'WATCHING'),
      isNull(watchlist.deletedAt),
    ];
    if (applyTrendFilter) conditions.push(eq(watchlist.trendFlag, true));

    const rows = await db
      .select()
      .from(watchlist)
      .where(and(...conditions))
      .orderBy(desc(watchlist.createdAt));

    return rows
      .filter((row) => !holdingCodes.has(String(row.stockCode || '').trim()))
      .map((row) => ({
        watchlistId: row.id,
        stockCode: row.stockCode,
        stockName: row.stockName,
        dkStatus: row.dkStatus,
        bollStatus: row.bollStatus,
        price: row.lastPrice != null ? Number(row.lastPrice) : null,
        changePct: row.lastChangePct != null ? Number(row.lastChangePct) : null,
        dataDate: row.paramsTradeDate ? String(row.paramsTradeDate) : null,
        aiSuggest: '',
        aiReason: '',
        aiAssessment: null,
        // 未分析态：null 表示「尚未跑 AI」，与 SUCCESS/FAILED 显式区分
        aiOutcome: null,
        manualDecision: '',
        manualNote: '',
        watchScore: row.watchScore,
        turnoverRate: row.lastTurnoverRate != null ? Number(row.lastTurnoverRate) : null,
        turnoverMa20: row.turnoverMa20 != null ? Number(row.turnoverMa20) : null,
        sectorNames: row.lastSectorNames ? String(row.lastSectorNames).split(',').filter(Boolean) : [],
        hotSectors: row.lastHotSectors ? String(row.lastHotSectors).split(',').filter(Boolean) : [],
        trendFlag: Boolean(row.trendFlag),
        trendReasons: row.trendReasons ? String(row.trendReasons).split('；').filter(Boolean) : [],
      }));
  }

  /**
   * 用 watchlist 表当前值刷新检查项的 watchScore。
   * 为什么需要：检查结果以 JSON 持久化在 review_records 中，积分随时会被 AI 计分改写，
   * 直接用旧快照会导致刷新页面后积分回退。
   * 已退出关注列表（不存在/已软删）的条目保留原值，不做改动。
   */
  private async hydrateWatchScore(items: WatchlistPurchaseCheckItem[]) {
    const ids = items
      .map((it) => Number(it.watchlistId))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) return;
    const db = getDb();
    const rows = await db
      .select({ id: watchlist.id, watchScore: watchlist.watchScore })
      .from(watchlist)
      .where(inArray(watchlist.id, ids));
    const map = new Map(rows.map((r) => [Number(r.id), r]));
    for (const it of items) {
      const row = map.get(Number(it.watchlistId));
      if (!row) continue;
      it.watchScore = row.watchScore;
    }
  }

  /** 持久化购入检查 JSON */
  private async saveWatchlistPurchaseCheck(
    reviewId: number,
    check: WatchlistPurchaseCheck,
  ) {
    const db = getDb();
    // todayClearedReminders 是动态计算字段，不持久化到 review_records.watchlistPurchaseCheck，
    // 避免保存后把"今天"的提醒固化下来，次日打开页面时依然显示历史提醒
    const { todayClearedReminders: _ignored, ...persistPayload } = check;
    const payload = {
      ...persistPayload,
      updatedAt: this.nowIso(),
    };
    await db
      .update(reviewRecords)
      .set({
        watchlistPurchaseCheck: payload,
        updatedAt: new Date(),
      } as Record<string, unknown>)
      .where(and(eq(reviewRecords.id, reviewId), isNull(reviewRecords.deletedAt)));
    // 返回时补回调用方传入的 todayClearedReminders（如没有就是 undefined）
    return { ...payload, todayClearedReminders: check.todayClearedReminders } as WatchlistPurchaseCheck;
  }

  /**
   * 恢复「僵尸 AI_RUNNING」状态（进程重启后 DB 遗留 AI_RUNNING，但进程内任务已不存在）：
   * - 所有候选均已产出 AI 建议 → 直接置 CONFIRMED 放行（复用 finalize，scoreApplied 幂等保证不重复计分、不重复跑 AI）
   * - 否则 → 重置为 PENDING，允许 run-ai 重新触发完整分析
   * 返回恢复后的检查对象（已落库）
   */
  private async recoverZombieWatchlistCheck(
    reviewId: number,
    check: WatchlistPurchaseCheck,
    userId: number,
  ): Promise<WatchlistPurchaseCheck> {
    const allAnalyzed = check.items.length > 0 && check.items.every((it) => it.aiSuggest);
    if (allAnalyzed) {
      return this.finalizeWatchlistPurchaseCheckConfirmed(reviewId, check.items, userId);
    }
    return this.saveWatchlistPurchaseCheck(reviewId, {
      ...check,
      status: 'PENDING',
    });
  }

  /**
   * 获取关注股购入检查：已有则返回；否则按当前关注列表生成骨架并落库
   * 无候选时直接 CONFIRMED，便于完成门禁放行；
   * 所有返回路径都会注入今日清零 todayClearedReminders（动态生成，不落库）
   */
  async getWatchlistPurchaseCheck(userId: number, reviewId: number) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) throw new Error('复盘记录不存在');

    // 1. 动态计算今日提醒（任何返回分支都需注入）
    const todayClearedReminders = await this.buildTodayClearedReminders(userId);

    // 参数刷新摘要：读取时动态计算，保证 15:00 刷新后打开面板能看到最新的「刷新 N / 命中 M」
    const attachParamSummary = async (check: WatchlistPurchaseCheck): Promise<WatchlistPurchaseCheck> => {
      try {
        const meta = await watchlistParamRefreshService.getParamMeta(userId);
        return {
          ...check,
          paramSummary: {
            tradeDate: meta.tradeDate,
            refreshedAt: meta.refreshedAt,
            totalWatch: meta.totalWatch,
            trendCount: Array.isArray(check.items) ? check.items.length : 0,
          },
        };
      } catch (error: any) {
        logger.warn(`关注股检查参数摘要计算失败: reviewId=${reviewId}, ${error?.message || error}`);
        return check;
      }
    };

    const existing = this.asPurchaseCheck(review.watchlistPurchaseCheck);
    if (existing) {
      // 已存结果中的关注等级/积分随时会被手动调整或 AI 计分改写，
      // 返回前用 watchlist 表当前值刷新，避免刷新页面后等级回退成旧快照
      await this.hydrateWatchScore(existing.items);
      // 旧逻辑即使有失败项也会自动置 CONFIRMED 并计分，导致「重新跑 AI」被幂等短路。
      // 这里自愈为 AI_DONE：保留失败项、允许只重试失败项；已成功项不重复计费。
      if (existing.status === 'CONFIRMED' && !isAllAnalyzed(existing.items)) {
        const healed = await this.saveWatchlistPurchaseCheck(reviewId, {
          ...existing,
          status: 'AI_DONE',
          scoredWatchlistIds: existing.scoredWatchlistIds?.length
            ? existing.scoredWatchlistIds
            : inferLegacyScoredIds(existing.items, existing.scoreApplied === true),
        });
        logger.info(
          `关注股购入检查自愈为 AI_DONE: reviewId=${reviewId}, `
            + `retryItems=${selectRetryIndexes(existing.items).length}`,
        );
        return { ...(await attachParamSummary(healed)), todayClearedReminders };
      }
      // 已确认或 AI 已完成：直接返回；PENDING 且空列表时仍可刷新候选
      if (existing.status === 'CONFIRMED' || existing.status === 'AI_DONE') {
        return { ...(await attachParamSummary(existing)), todayClearedReminders };
      }
      // 僵尸 AI_RUNNING 恢复：进程重启后 DB 状态遗留 AI_RUNNING，而进程内任务已不存在，
      // 若直接返回会导致前端完成门禁永久拦截、AI 也无法重新触发（见 recoverZombieWatchlistCheck）
      if (existing.status === 'AI_RUNNING' && !this.runningAiTasks.has(`watchlist:${reviewId}`)) {
        const recovered = await this.recoverZombieWatchlistCheck(reviewId, existing, userId);
        return { ...(await attachParamSummary(recovered)), todayClearedReminders };
      }
      // 改造前生成的全量候选（无 trendFlag 字段）在未完成状态下重建，
      // 避免继续对无趋势项跑 AI；已完成/已确认的历史复盘保持原样。
      const isLegacyCandidate = existing.items.some((item) => item.trendFlag === undefined);
      if (existing.items.length > 0 && !isLegacyCandidate) {
        return { ...(await attachParamSummary(existing)), todayClearedReminders };
      }
    }

    const items = await this.buildWatchlistPurchaseCandidates(userId, review);
    const check: WatchlistPurchaseCheck = {
      status: items.length === 0 ? 'CONFIRMED' : 'PENDING',
      updatedAt: this.nowIso(),
      items,
      // todayClearedReminders 暂时不填，saveWatchlistPurchaseCheck 会剥离不落库，然后返回时补回我们计算的值
    };
    const saved = await this.saveWatchlistPurchaseCheck(reviewId, check);
    return { ...(await attachParamSummary(saved)), todayClearedReminders };
  }

  /**
   * 止损破位关注股 38 战法复盘（环节3「止损破位 · 38战法跟踪」）
   * 轻量校验复盘归属，避免复用 getReviewById 的全量 JOIN / 自愈逻辑。
   */
  async getStopLossWatchAnalysis(userId: number, reviewId: number) {
    const db = getDb();
    const [review] = await db
      .select({ id: reviewRecords.id })
      .from(reviewRecords)
      .where(and(
        eq(reviewRecords.id, reviewId),
        eq(reviewRecords.userId, userId),
        isNull(reviewRecords.deletedAt),
      ))
      .limit(1);
    if (!review) throw new Error('复盘记录不存在');
    return stopLossWatchService.analyze(userId);
  }

  /**
   * 启动关注股购入检查 AI 任务（异步启动器，立即返回）
   * 幂等：进程内任务真实在跑（runningAiTasks）时直接返回当前进度，不重复启动；
   * DB 中的 AI_RUNNING 若进程内无任务，视为进程重启后的僵尸状态，先恢复（recoverZombieWatchlistCheck）再启动
   * 实际串行 AI 循环由 executeWatchlistPurchaseAiTask 在后台执行，进度边跑边写库，前端通过 GET 轮询
   */
  async runWatchlistPurchaseCheckAi(userId: number, reviewId: number, opts?: { force?: boolean }) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) throw new Error('复盘记录不存在');

    // 预计算今日清零提醒：所有返回路径统一注入
    const todayClearedReminders = await this.buildTodayClearedReminders(userId);

    let check = this.asPurchaseCheck(review.watchlistPurchaseCheck);
    if (
      !check
      || check.status === 'PENDING'
      || !check.items.length
      // 旧记录：全部/部分失败却被置 CONFIRMED；先自愈，否则下面的 CONFIRMED 分支会直接返回
      || (check.status === 'CONFIRMED' && !isAllAnalyzed(check.items))
    ) {
      check = await this.getWatchlistPurchaseCheck(userId, reviewId);
    }
    if (!check.items.length) {
      return { ...check, todayClearedReminders };
    }
    // 幂等：仅当进程内任务真实存在时跳过（原先同时判断 DB 的 AI_RUNNING，
    // 但进程重启后 DB 状态会遗留为 AI_RUNNING 的僵尸状态，照旧判断会导致 AI 永远无法重新触发，
    // 前端完成门禁永久拦截——见 recoverZombieWatchlistCheck）
    const taskKey = `watchlist:${reviewId}`;
    if (this.runningAiTasks.has(taskKey)) {
      return { ...check, todayClearedReminders };
    }
    // 僵尸 AI_RUNNING 恢复：进程重启后遗留状态，先恢复再走正常启动流程
    if (check.status === 'AI_RUNNING') {
      check = await this.recoverZombieWatchlistCheck(reviewId, check, userId);
    }
    // 恢复后已确认（所有候选此前已完成 AI）→ 直接放行，无需重新跑 AI
    if (check.status === 'CONFIRMED') {
      return { ...check, todayClearedReminders };
    }

    check = await this.saveWatchlistPurchaseCheck(reviewId, {
      ...check,
      status: 'AI_RUNNING',
    });

    // fire-and-forget：后台执行串行 AI，失败已在 execute 内落库兜底，这里仅记日志
    this.runningAiTasks.add(taskKey);
    this.executeWatchlistPurchaseAiTask(reviewId, taskKey, [...check.items], userId, opts?.force === true)
      .catch((error: any) => {
        logger.warn(`关注股购入检查 AI 后台任务异常: reviewId=${reviewId}, error=${error?.message || error}`);
      });

    return { ...check, todayClearedReminders };
  }

  /** 后台执行：全量走工作流批量扇出（边跑边写库，供前端轮询进度） */
  private async executeWatchlistPurchaseAiTask(
    reviewId: number,
    taskKey: string,
    items: WatchlistPurchaseCheckItem[],
    userId: number,
    force = false,
  ) {
    let aiFatal: WatchlistPurchaseAiFatalError | null = null;
    try {
      // 只重试失败项：已成功的项不重复取数、不重复调用模型
      const retryIndexes = selectRetryIndexes(items);
      if (retryIndexes.length) {
        // 结果先回填到内存 items，由 finalize 统一落库，避免中途覆盖 scoreApplied/scoredWatchlistIds
        aiFatal = await this.runWatchlistPurchaseViaWorkflow(reviewId, items, userId, retryIndexes, force);
      }

      // 全部成功才自动确认（CONFIRMED）并按 AI 建议计分；仍有失败则落 AI_DONE 供再次重试
      // 致命错误（余额/配额/定义）随检查结果落库，供前端弹框说明
      await this.finalizeWatchlistPurchaseCheckConfirmed(reviewId, items, userId, aiFatal);
    } catch (err: any) {
      await this.finalizeWatchlistPurchaseCheckConfirmed(reviewId, items, userId, aiFatal);
      throw err;
    } finally {
      this.runningAiTasks.delete(taskKey);
    }
  }

  /** 单项 AI 结果映射（串行与工作流两条路径共用，避免字段口径分叉） */
  private applyWatchlistPurchaseEval(items: WatchlistPurchaseCheckItem[], index: number, parsed: any) {
    const item = items[index];
    const aiSuggest = stockEvalService.normalizePurchaseSuggest(String(parsed?.suggest || ''));
    items[index] = {
      ...item,
      // 用 AI 回填名称时先过滤乱码，异常则保留原库表名称（防止新浪 GBK 乱码覆盖）
      stockName: parsed?.name && !isLikelyGarbledName(parsed.name) ? parsed.name : item.stockName,
      price: parsed?.price ?? null,
      changePct: parsed?.changePct ?? null,
      dataDate: parsed?.dataDate || null,
      aiSuggest: aiSuggest || '',
      // 二次兜底（与渠道商分支对齐）：模型复刻提示词示例占位文案时不得透出到展示层
      aiReason: stockEvalService.cleanPlaceholderText(parsed?.reason || parsed?.advice || ''),
      aiAssessment: parsed ? { ...parsed } : null,
      // 成功项也显式标记（前端不靠 aiReason 是否为空推断成败）
      aiOutcome: buildSuccessOutcome(),
      // 保留已有人工决策
      manualDecision: item.manualDecision || '',
      manualNote: item.manualNote || '',
    };
  }

  /**
   * 单项失败映射（与 legacy catch 分支同构）
   * 失败类别与渠道商链路共用同一枚举：DATA_FETCH / LLM_CALL / QUOTA_BLOCKED / INVALID_DEFINITION。
   */
  private markWatchlistPurchaseItemFailed(
    items: WatchlistPurchaseCheckItem[],
    index: number,
    failure: { category: AiFailureCategory; errorCode?: string | number | null; message?: string | null },
  ) {
    const message = failure.message || 'AI 分析失败';
    items[index] = {
      ...items[index],
      price: null,
      changePct: null,
      dataDate: null,
      aiSuggest: '',
      aiReason: message,
      aiAssessment: null,
      aiOutcome: buildFailureOutcome({
        category: failure.category,
        errorCode: failure.errorCode ?? null,
        message,
      }),
    };
  }

  /**
   * 工作流路径执行关注股购入检查（全量走 watchlist_purchase_v1，无灰度开关）
   * 失败按结构化失败项落库并返回，不再回落串行 legacy 路径。
   * 项数超过 watchBatch.maxItems 时自动分批串行执行（77>48 拆 48+29）。
   * 错误分层：
   *   - 可跳过的单只错误（输出解析失败/节点失败/取数失败）：跳过该股、记日志、继续剩余项；
   *   - 不可跳过的致命错误（余额/鉴权/配额/定义）：记录日志并中止后续批次，剩余项统一标记，
   *     返回致命错误对象供 finalize 落库，前端轮询后弹框说明。
   */
  private async runWatchlistPurchaseViaWorkflow(
    reviewId: number,
    items: WatchlistPurchaseCheckItem[],
    userId: number,
    targetIndexes?: number[],
    force = false,
  ): Promise<WatchlistPurchaseAiFatalError | null> {
    const mode = await stockEvalService.resolveWatchlistPurchaseAiMode({ requireEnabled: true });
    const model = await stockEvalService.resolveWatchlistPurchaseAiModel();

    // 默认跑全部项；重试时只传失败项下标，已成功项不重复取数、不重复调用模型
    const indexes = Array.from(new Set(
      (targetIndexes && targetIndexes.length ? targetIndexes : items.map((_, i) => i))
        .filter((i) => Number.isInteger(i) && i >= 0 && i < items.length),
    ));

    // 当天 15:00 后已成功检查过的股票：跳过 LLM 并复用结果；手动“重新分析”传 force=true 时忽略
    const latestMap = force
      ? new Map<string, StockCheckLatestRow>()
      : await getLatestMap(userId, 'WATCHLIST_PURCHASE', indexes.map((i) => items[i]?.stockCode));
    const pendingIndexes: number[] = [];
    let reusedCount = 0;
    for (const i of indexes) {
      const code = String(items[i]?.stockCode || '').trim();
      const row = latestMap.get(code);
      const reusable = parseReusableResult(row);
      if (!force && row && isCheckFreshForNow(row.validDate) && reusable) {
        // 复用当天结果：只回填 AI 字段，人工决策/备注保留当前复盘
        this.applyWatchlistPurchaseEval(items, i, reusable);
        reusedCount += 1;
        continue;
      }
      pendingIndexes.push(i);
    }
    if (reusedCount > 0) {
      logger.info(
        `[ai-workflow] 关注股购入检查跳过已检查: reviewId=${reviewId}, 跳过${reusedCount}只, 待检查${pendingIndexes.length}只`,
      );
    }
    if (pendingIndexes.length === 0) return null;

    // 逐项只读取数 + 拼装（与 legacy 同一函数）；prepared 留在本地用于结果还原与战法落库
    // 单只取数失败不终止整批：记为失败项，其余项继续扇出（与 LLM 单只失败的 continue 同语义）
    const preparedList: Array<Awaited<ReturnType<typeof stockEvalService.prepareWatchlistPurchaseWorkflowItem>> | null>
      = new Array(items.length).fill(null);
    const runnableIndexes: number[] = [];
    for (const i of pendingIndexes) {
      try {
        preparedList[i] = await stockEvalService.prepareWatchlistPurchaseWorkflowItem(items[i].stockCode, userId, mode);
        runnableIndexes.push(i);
      } catch (error: any) {
        preparedList[i] = null;
        logger.warn(
          `[ai-workflow] 关注股购入检查单只取数失败: reviewId=${reviewId}, code=${items[i].stockCode}, error=${error?.message || error}`,
        );
        this.markWatchlistPurchaseItemFailed(items, i, {
          category: 'DATA_FETCH',
          errorCode: error?.errorCode ?? null,
          message: error?.message || '取数失败',
        });
      }
    }
    // 全部取数失败：无可扇出项，已按失败项落库，直接返回（不回落，避免重复取数）
    if (runnableIndexes.length === 0) return null;

    // 每一项是一个 llm 节点调用，按该项模式的真实系数（单角色 1）折算总额
    const watchlistModeFactor = await resolveModeLlmCallFactor(mode.id);

    // 批量上限与发布版 watchBatch.maxItems 同源（182 seed 当前为 48）；读取失败回退 48，行为不劣于现状
    let chunkSize = 48;
    try {
      chunkSize = (await resolveWorkflowBatchMaxItems(WATCHLIST_PURCHASE_WORKFLOW_KEY, 'watchBatch')) ?? chunkSize;
    } catch (error: any) {
      logger.warn(
        `[ai-workflow] 读取关注股工作流批量上限失败，回退 48: reviewId=${reviewId}, error=${error?.message || error}`,
      );
    }

    // 可跳过的单只错误：跳过该股并记日志，继续处理剩余项（不打断整批）
    const markItemFailed = (
      index: number,
      failure: { category: AiFailureCategory; errorCode?: string | number | null; message?: string | null },
    ) => {
      this.markWatchlistPurchaseItemFailed(items, index, failure);
      logger.warn(
        `[ai-workflow] 关注股分析失败，已跳过: reviewId=${reviewId}, code=${items[index]?.stockCode ?? '-'}, `
        + `name=${items[index]?.stockName ?? '-'}, category=${failure.category}, `
        + `errorCode=${failure.errorCode ?? '-'}, message=${String(failure.message || '').slice(0, 200)}`,
      );
    };

    // 单批结果处理：按下标回填已完成项，缺失/失败项才标失败。
    // 致命错误（配额/供应商 402）会中止整批，但已完成项已经花过钱，
    // 执行器通过 thrown.batchOutput 把完整数组带回来，这里必须保留它们。
    const processWatchlistChunkOutcome = async (
      chunkIndexes: number[],
      outcome: WorkflowRunOutcome | null,
      thrown: any,
    ): Promise<void> => {
      const thrownBatch = (thrown as any)?.batchOutput ?? (outcome as any)?.batchOutput;
      const outcomeItems = outcome && outcome.output && typeof outcome.output === 'object'
        ? (outcome.output as any).items
        : null;
      const outItems: any[] | null = Array.isArray(thrownBatch)
        ? thrownBatch
        : Array.isArray(outcomeItems) ? outcomeItems : null;

      if (outItems) {
        for (let pos = 0; pos < chunkIndexes.length; pos++) {
          const i = chunkIndexes[pos];
          const outItem = outItems[pos];
          if (!outItem) {
            markItemFailed(i, {
              category: 'LLM_CALL',
              errorCode: null,
              message: 'AI 分析未返回结果',
            });
            continue;
          }
          // 批量失败占位：保留真实错误码（如 MAX_LLM_CALLS_EXCEEDED），不要统一降级成 LLM_CALL
          if ((outItem as any)._error) {
            const rawError = (outItem as any)._error;
            markItemFailed(i, {
              category: classifyFailureCategory(String(rawError.nodeKey ?? 'watchLlm'), rawError.errorCode ?? null),
              errorCode: rawError.errorCode ?? null,
              message: rawError.message || 'AI 分析失败',
            });
            continue;
          }
          if (outItem.ok === false) {
            // 聚合节点已给出稳定类别（LLM_CALL / QUOTA_BLOCKED / INVALID_DEFINITION），直接沿用
            markItemFailed(i, {
              category: (outItem?.error?.category as AiFailureCategory) || 'LLM_CALL',
              errorCode: outItem?.error?.errorCode ?? null,
              message: outItem?.error?.message || 'AI 分析失败',
            });
            continue;
          }
          const prepared = preparedList[i];
          if (!prepared) {
            markItemFailed(i, {
              category: 'DATA_FETCH',
              errorCode: null,
              message: '缺少取数上下文，无法还原 AI 结果',
            });
            continue;
          }
          try {
            // 回读 llm 节点记录的同一行 ai_mode_runs：parseResult/responseLog 与 legacy 兜底解析同源
            const aiModeRunId = Number(outItem.aiModeRunId);
            if (!Number.isFinite(aiModeRunId) || aiModeRunId <= 0) {
              throw new Error('AI 结果缺少 aiModeRunId');
            }
            const runRaw = await stockEvalService.loadWatchlistPurchaseRunRaw(aiModeRunId);
            const evalResult = await stockEvalService.buildWatchlistPurchaseEvalFromRun(
              items[i].stockCode,
              prepared.prepared,
              runRaw.parseResult ?? outItem.data ?? null,
              runRaw.responseLog,
            );
            this.applyWatchlistPurchaseEval(items, i, evalResult.parsed);
            // 成功才登记「当天最新检查」：失败不写，保证可重试
            await markSuccess({
              userId,
              scene: 'WATCHLIST_PURCHASE',
              stockCode: items[i].stockCode,
              result: evalResult.parsed,
              runId: outcome?.runId ?? null,
            });
            await stockEvalService.persistWatchlistPurchaseSideEffects(userId, prepared.prepared);
          } catch (error: any) {
            markItemFailed(i, {
              category: 'LLM_CALL',
              errorCode: error?.errorCode ?? null,
              message: error?.message || 'AI 分析失败',
            });
          }
        }
        return;
      }

      const errorMessage = outcome?.errorMessage ?? String(thrown?.message || '');
      const quotaBlocked = Boolean(outcome?.fallbackBlocked)
        || String(thrown?.errorCode || '') === 'QUOTA_PREFLIGHT_EXCEEDED';

      // 没有任何可回填结果（预检拒绝/定义错误等）：按整体失败落库，不再回落串行路径
      const reason = outcome?.fallbackBlocked ?? (quotaBlocked ? 'quota_preflight' : 'fail_fast');
      for (const i of chunkIndexes) {
        markItemFailed(i, {
          category: quotaBlocked ? 'QUOTA_BLOCKED' : 'LLM_CALL',
          errorCode: outcome?.fallbackBlocked ?? (quotaBlocked ? 'QUOTA_PREFLIGHT_EXCEEDED' : null),
          message: `[${reason}] ${errorMessage || 'AI 分析失败'}`,
        });
      }
      logger.warn(
        `[ai-workflow] 关注股购入检查批次失败(fail_fast): reviewId=${reviewId}, batchItems=${chunkIndexes.length}, error=${errorMessage}`,
      );
    };

    /** 判定本批是否为不可跳过的致命错误；命中后不再启动后续批次 */
    const detectFatal = (
      outcome: WorkflowRunOutcome | null,
      thrown: any,
    ): WatchlistPurchaseAiFatalError | null => {
      const errorCode = String(outcome?.errorCodeName || thrown?.errorCode || '').trim();
      const message = String(outcome?.errorMessage || thrown?.message || '').trim();
      const byCode = classifyWatchlistFatalError(errorCode, message);
      if (byCode) return byCode;
      // 预检阻断（0 次调用）可能只有 fallbackBlocked，没有细分码
      if (outcome?.fallbackBlocked) {
        return classifyWatchlistFatalError(
          outcome.fallbackBlocked === 'quota_preflight' ? 'QUOTA_PREFLIGHT_EXCEEDED' : 'MAX_LLM_CALLS_EXCEEDED',
          message || 'AI 配额不足，分析已中止',
        );
      }
      return null;
    };

    // 自动分批：串行逐批执行（批内并发仍由容器 config.concurrency 控制），避免 items>maxItems 整批 fail_fast
    let aiFatal: WatchlistPurchaseAiFatalError | null = null;
    let stoppedAt = runnableIndexes.length;
    for (let start = 0, partNo = 0; start < runnableIndexes.length; start += chunkSize) {
      const chunkIndexes = runnableIndexes.slice(start, start + chunkSize);
      partNo += 1;
      let outcome: WorkflowRunOutcome | null = null;
      let thrown: any = null;
      try {
        outcome = await runWorkflow({
          workflowKey: WATCHLIST_PURCHASE_WORKFLOW_KEY,
          userId,
          input: {
            modeId: mode.id,
            modelId: model.id,
            items: chunkIndexes.map((i) => ({
              watchlistId: items[i].watchlistId,
              stockCode: items[i].stockCode,
              stockName: items[i].stockName,
              keyword: items[i].stockCode,
              prompt: preparedList[i]!.prompt,
            })),
          },
          bizKey: `watchlist_purchase:${reviewId}:p${partNo}`,
          triggerType: 'SCHEDULED',
          // 预检取数：本批实际可扇出项数 × 模式真实调用系数；不足则 0 次 LLM 直接失败
          expectedLlmCalls: chunkIndexes.length * watchlistModeFactor.factor,
        });
      } catch (error: any) {
        thrown = error;
        logger.warn(
          `[ai-workflow] 关注股购入检查执行异常: reviewId=${reviewId}, part=${partNo}, error=${error?.message || error}`,
        );
      }
      await processWatchlistChunkOutcome(chunkIndexes, outcome, thrown);
      const fatal = detectFatal(outcome, thrown);
      if (fatal) {
        aiFatal = fatal;
        stoppedAt = start + chunkIndexes.length;
        logger.error(
          `[ai-workflow] 关注股购入检查遇致命错误，中止后续批次: reviewId=${reviewId}, part=${partNo}, `
          + `code=${fatal.errorCode ?? '-'}, message=${fatal.message.slice(0, 300)}`,
        );
        break;
      }
    }

    // 因致命错误未启动的剩余项：统一标记失败并记日志，不再发起真实调用
    if (aiFatal) {
      const remaining = runnableIndexes.slice(stoppedAt);
      if (remaining.length) {
        for (const i of remaining) {
          markItemFailed(i, {
            category: aiFatal.category,
            errorCode: aiFatal.errorCode ?? null,
            message: `已中止：${aiFatal.message}`,
          });
        }
        logger.warn(
          `[ai-workflow] 关注股购入检查致命错误，跳过剩余未启动项: reviewId=${reviewId}, skipped=${remaining.length}, `
          + `code=${aiFatal.errorCode ?? '-'}`,
        );
      }
    }
    return aiFatal;
  }

  /**
   * AI 收尾：全部成功才置 CONFIRMED 并计分；否则保留 AI_DONE，允许只重试失败项。
   * 计分按逐项 ID 幂等：旧记录已计过分的成功项不会重复加分，新补跑成功的项只加一次。
   */
  private async finalizeWatchlistPurchaseCheckConfirmed(
    reviewId: number,
    items: WatchlistPurchaseCheckItem[],
    userId: number,
    aiFatal: WatchlistPurchaseAiFatalError | null = null,
  ): Promise<WatchlistPurchaseCheck> {
    const review = await this.getReviewById(userId, reviewId);
    const check = review?.watchlistPurchaseCheck
      ? this.asPurchaseCheck(review.watchlistPurchaseCheck)
      : null;
    // 注意区分「显式空数组」和「字段缺失」：
    // 自愈时已确认没有任何项计过分，会写入 []；此时补跑成功项必须正常计分。
    const scoredIds = Array.isArray(check?.scoredWatchlistIds)
      ? check.scoredWatchlistIds
      : inferLegacyScoredIds(items, check?.scoreApplied === true);

    if (!isAllAnalyzed(items)) {
      return this.saveWatchlistPurchaseCheck(reviewId, {
        status: 'AI_DONE',
        updatedAt: this.nowIso(),
        items,
        // 致命错误落库：前端轮询到后弹框说明；本轮无致命错误则显式清空
        aiFatalError: aiFatal,
        scoreApplied: check?.scoreApplied === true,
        scoredWatchlistIds: scoredIds,
      });
    }

    const deltas = buildScoreDeltas(items, scoredIds);
    if (deltas.length) {
      // AI 建议 → 积分增量：建议购入+1 / 观望0 / 不购入-1；只处理未计分项
      await watchlistService.applyDecisionScores(userId, deltas);
    }
    return this.saveWatchlistPurchaseCheck(reviewId, {
      status: 'CONFIRMED',
      updatedAt: this.nowIso(),
      items,
      aiFatalError: aiFatal,
      scoreApplied: true,
      scoredWatchlistIds: items
        .map((it) => Number(it.watchlistId))
        .filter((id) => Number.isFinite(id) && id > 0),
    });
  }

  /** 保存人工决策；全部确认后 status=CONFIRMED */
  async saveWatchlistPurchaseCheckDecisions(
    userId: number,
    reviewId: number,
    body: {
      items?: Array<{
        watchlistId: number;
        stockCode?: string;
        manualDecision?: string;
        manualNote?: string;
      }>;
      confirm?: boolean;
    },
  ) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) throw new Error('复盘记录不存在');

    // 预计算今日清零提醒：所有返回路径统一注入
    const todayClearedReminders = await this.buildTodayClearedReminders(userId);

    let check = this.asPurchaseCheck(review.watchlistPurchaseCheck);
    if (!check) {
      check = await this.getWatchlistPurchaseCheck(userId, reviewId);
    }

    const incoming = Array.isArray(body?.items) ? body.items : [];
    const byId = new Map(incoming.map((it) => [Number(it.watchlistId), it]));

    const items: WatchlistPurchaseCheckItem[] = check.items.map((item) => {
      const patch = byId.get(Number(item.watchlistId));
      if (!patch) return item;
      const manualDecision = this.assertPurchaseSuggest(patch.manualDecision, '人工决策');
      const next: WatchlistPurchaseCheckItem = {
        ...item,
        manualDecision: manualDecision || item.manualDecision || '',
        manualNote: patch.manualNote != null ? String(patch.manualNote) : (item.manualNote || ''),
      };
      return next;
    });

    if (items.length === 0) {
      const saved = await this.saveWatchlistPurchaseCheck(reviewId, {
        status: 'CONFIRMED',
        updatedAt: this.nowIso(),
        items,
        scoredWatchlistIds: check.scoredWatchlistIds,
      });
      return { ...saved, todayClearedReminders };
    }

    const allDecided = items.every((it) => Boolean(String(it.manualDecision || '').trim()));
    const wantConfirm = body?.confirm === true;

    if (wantConfirm) {
      if (check.status !== 'AI_DONE' && check.status !== 'CONFIRMED') {
        throw new Error('请先完成关注股购入检查的 AI 分析后再确认');
      }
      const undecided = items.filter((it) => !String(it.manualDecision || '').trim());
      if (undecided.length > 0) {
        const names = undecided.map((it) => `${it.stockName}(${it.stockCode})`).join('、');
        throw new Error(`以下关注股尚未确认购入决策：${names}`);
      }

      // 关注股累计积分（幂等）：同一复盘仅在首次确认时累计一次，避免重复确认重复加减分
      const alreadyScored = check.scoreApplied === true;
      const exitedStocks: Array<{ stockCode: string; stockName: string; score: number }> = [];
      if (!alreadyScored) {
        // 人工决策 → 积分增量映射：建议购入+1 / 观望0 / 不购入-1
        const DECISION_DELTA: Record<string, number> = { '建议购入': 1, '观望': 0, '不购入': -1 };
        const deltas = items.map((it) => ({
          watchlistId: Number(it.watchlistId),
          delta: DECISION_DELTA[String(it.manualDecision || '')] ?? 0,
        }));
        const res = await watchlistService.applyDecisionScores(userId, deltas);
        exitedStocks.push(...res.exited);
      }

      const saved = await this.saveWatchlistPurchaseCheck(reviewId, {
        status: 'CONFIRMED',
        updatedAt: this.nowIso(),
        items,
        scoreApplied: true,
        // 已计分项保持幂等：本次新计分则把全部项标记为已计分
        scoredWatchlistIds: alreadyScored
          ? (check.scoredWatchlistIds ?? inferLegacyScoredIds(items, true))
          : items.map((it) => Number(it.watchlistId)).filter((id) => Number.isFinite(id) && id > 0),
      });
      // 已累计过积分时本次无新增退出（不携带退出名单）
      return { ...saved, todayClearedReminders, exitedStocks };
    }

    // 未显式 confirm：仅保存草稿决策；若已全部决策且 AI 已完成则升为 CONFIRMED
    let nextStatus = check.status;
    if (check.status === 'AI_RUNNING') {
      nextStatus = 'AI_RUNNING';
    } else if (allDecided && (check.status === 'AI_DONE' || check.status === 'CONFIRMED')) {
      nextStatus = 'CONFIRMED';
    } else if (check.status === 'CONFIRMED' && !allDecided) {
      nextStatus = 'AI_DONE';
    }

    const saved = await this.saveWatchlistPurchaseCheck(reviewId, {
      status: nextStatus,
      updatedAt: this.nowIso(),
      items,
      scoredWatchlistIds: check.scoredWatchlistIds,
    });
    return { ...saved, todayClearedReminders };
  }

  /** 完成复盘前门禁 */
  private async assertWatchlistPurchaseCheckConfirmed(
    userId: number,
    reviewId: number,
    review: { holdings?: Array<{ stockCode?: string | null }>; watchlistPurchaseCheck?: unknown },
  ) {
    let check = this.asPurchaseCheck(review.watchlistPurchaseCheck);
    if (!check) {
      // 尚未打开过检查面板：现场生成候选
      const items = await this.buildWatchlistPurchaseCandidates(userId, review);
      if (items.length === 0) return;
      throw new Error('请先完成关注股票购入检查后再提交个人复盘');
    }
    if (check.items.length === 0) return;
    if (check.status !== 'CONFIRMED') {
      throw new Error('请先完成关注股票购入检查（AI 分析）后再提交个人复盘');
    }
  }

  // ---------- 渠道商持仓检查 ----------

  private asChannelHoldingCheck(raw: unknown): ChannelHoldingCheck | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, any>;
    if (!Array.isArray(obj.items)) return null;
    return {
      status: (obj.status as ChannelHoldingCheckStatus) || 'PENDING',
      updatedAt: String(obj.updatedAt || ''),
      items: obj.items as ChannelHoldingCheckItem[],
    };
  }

  /** 校验渠道商持仓人工决策枚举（继续持有 / 不再持有） */
  private assertChannelHoldingDecision(
    value: string | null | undefined,
    label: string,
  ): '继续持有' | '不再持有' | '' {
    const s = String(value || '').trim();
    if (!s) return '';
    if (s !== '继续持有' && s !== '不再持有') {
      throw new Error(`${label}须为：继续持有 / 不再持有`);
    }
    return s;
  }

  /** 渠道商股票名称是否需要兜底解析：空值/等于代码/纯数字/交易所前缀+代码（如 sh601100）/乱码 */
  private static needsChannelStockNameResolve(name: string, stockCode: string): boolean {
    const s = String(name || '').trim();
    if (!s) return true;
    if (s === stockCode) return true;
    if (/^\d+$/.test(s)) return true;
    // 兼容 sh601100/sz000001/bj430047 这类把交易所 secid 当名称存入的脏数据
    if (/^(sh|sz|bj)\d{6}$/i.test(s)) return true;
    return s.includes('?') || s.includes('�');
  }

  /** 从启用渠道商及其未删股票生成候选 */
  private async buildChannelHoldingCandidates(userId: number): Promise<ChannelHoldingCheckItem[]> {
    const db = getDb();
    const rows = await db
      .select({
        channelId: channels.id,
        channelName: channels.name,
        stockId: channelStocks.id,
        stockCode: channelStocks.stockCode,
        stockName: channelStocks.stockName,
        buyRange: channelStocks.buyRange,
        stopLossRange: channelStocks.stopLossRange,
        position: channelStocks.position,
      })
      .from(channelStocks)
      .innerJoin(channels, eq(channels.id, channelStocks.channelId))
      .where(and(
        eq(channelStocks.userId, userId),
        isNull(channelStocks.deletedAt),
        eq(channels.enabled, true),
        isNull(channels.deletedAt),
      ))
      .orderBy(channels.id, channelStocks.id);

    // 脏数据修复：stock_name 为空/等于代码/纯数字/交易所前缀代码/乱码时，按代码逐级兜底解析真实名称
    // 收集需修复的 id→name 映射，生成结果后异步批量 UPDATE 回库，不阻塞返回
    const repairMap = new Map<number, string>();

    const items: ChannelHoldingCheckItem[] = await Promise.all(rows.map(async (row) => {
      let resolvedName = row.stockName;
      if (ReviewService.needsChannelStockNameResolve(row.stockName, row.stockCode)) {
        // 脏名修复：本地行情表 → 代码/名称互查（新浪 suggest 等）逐级兜底解析真实名称
        const resolved = await stockLookupService.resolveNameByCode(row.stockCode);
        if (resolved) {
          resolvedName = resolved;
          repairMap.set(Number(row.stockId), resolved);
          logger.info(
            `渠道商持仓检查修复股票名称: stockId=${row.stockId}, code=${row.stockCode}, ` +
            `old="${row.stockName}" -> new="${resolved}"`,
          );
        }
      }
      return {
        channelId: row.channelId,
        channelName: row.channelName,
        stockId: row.stockId,
        stockCode: row.stockCode,
        stockName: resolvedName,
        buyRange: row.buyRange,
        stopLossRange: row.stopLossRange,
        position: row.position,
        price: null,
        changePct: null,
        dataDate: null,
        aiSuggest: '',
        aiReason: '',
        aiAssessment: null,
        // 未分析态：null 表示「尚未跑 AI」，与 SUCCESS/FAILED 显式区分
        aiOutcome: null,
        manualDecision: '',
        manualNote: '',
      };
    }));

    // 异步批量回写 DB 中的脏名称（不阻塞接口返回）
    if (repairMap.size > 0) {
      (async () => {
        try {
          for (const [stockId, fixedName] of repairMap.entries()) {
            await db
              .update(channelStocks)
              .set({ stockName: fixedName, updatedAt: new Date() })
              .where(eq(channelStocks.id, stockId));
          }
          logger.info(`渠道商股票名称存量修复完成，共 ${repairMap.size} 条`);
        } catch (err: any) {
          logger.warn(`渠道商股票名称异步回写失败: ${err?.message || err}`);
        }
      })();
    }

    return items;
  }

  /** 持久化渠道商持仓检查 JSON */
  private async saveChannelHoldingCheck(reviewId: number, check: ChannelHoldingCheck) {
    const db = getDb();
    const payload: ChannelHoldingCheck = {
      ...check,
      updatedAt: this.nowIso(),
    };
    await db
      .update(reviewRecords)
      .set({
        channelHoldingCheck: payload,
        updatedAt: new Date(),
      } as Record<string, unknown>)
      .where(and(eq(reviewRecords.id, reviewId), isNull(reviewRecords.deletedAt)));
    return payload;
  }

  /**
   * 恢复「僵尸 AI_RUNNING」状态（进程重启后 DB 遗留 AI_RUNNING，但进程内任务已不存在）：
   * - 所有候选均已产出 AI 建议 → 直接置 AI_DONE（渠道商检查收尾状态，人工可重确认）
   * - 否则 → 重置为 PENDING，允许 run-ai 重新触发完整分析
   * 返回恢复后的检查对象（已落库）
   */
  private async recoverZombieChannelCheck(
    reviewId: number,
    check: ChannelHoldingCheck,
  ): Promise<ChannelHoldingCheck> {
    const allAnalyzed = check.items.length > 0 && check.items.every((it) => it.aiSuggest);
    return this.saveChannelHoldingCheck(reviewId, {
      ...check,
      status: allAnalyzed ? 'AI_DONE' : 'PENDING',
    });
  }

  /**
   * 获取渠道商持仓检查：已有则返回；否则按当前渠道商股票生成骨架并落库
   * 无渠道商或全部无股票时直接 CONFIRMED，便于完成门禁放行
   * refresh=true（新增股票后强制刷新）：重建候选并与旧缓存合并，
   * 同一 stockId 保留行情/AI 建议/人工决策，候选集合变化时按内容推导状态
   */
  async getChannelHoldingCheck(userId: number, reviewId: number, refresh = false) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) throw new Error('复盘记录不存在');

    const existing = this.asChannelHoldingCheck(review.channelHoldingCheck);

    // 即使沿用缓存：若缓存中存在 stockName=代码/脏值 的历史遗留项，也强制进入 rebuild 流程
    // 让 buildChannelHoldingCandidates 从 channel_stocks 表（结合 stock_prices 兜底）取正确名称，
    // 同时保留原有行情/AI建议/人工决策，彻底修复复盘 JSON 里的脏名称。
    const existingHasDirtyNames = Array.isArray(existing?.items)
      && existing.items.some((it) => ReviewService.needsChannelStockNameResolve(it.stockName, it.stockCode));
    const effectiveRefresh = refresh || existingHasDirtyNames;

    // 非刷新模式沿用缓存逻辑（AI 进行中/已完成/已有候选直接返回）
    if (!effectiveRefresh && existing) {
      if (existing.status === 'CONFIRMED' || existing.status === 'AI_DONE') {
        return existing;
      }
      // 僵尸 AI_RUNNING 恢复：进程重启后 DB 状态遗留，进程内任务已不存在时自愈
      // （否则渠道商面板永久卡在「AI 分析中」，且 run-ai 幂等判断同样拒绝重启）
      if (existing.status === 'AI_RUNNING' && !this.runningAiTasks.has(`channel:${reviewId}`)) {
        return this.recoverZombieChannelCheck(reviewId, existing);
      }
      if (existing.items.length > 0) return existing;
    }
    // AI 运行中：
    // - 刷新模式（refresh=1 或缓存存在脏名）：做「裁剪式刷新」——按当前 channel_stocks 剔除已删除的股票，
    //   保留 AI_RUNNING 状态与其余项的 AI/人工结果，不整体重建（避免覆盖后台任务进度；新增股票仍待本轮 AI 结束后刷新生效）
    // - 普通轮询：原样返回，行为不变
    if (existing?.status === 'AI_RUNNING') {
      if (!effectiveRefresh) return existing;
      const pruneCandidates = await this.buildChannelHoldingCandidates(userId);
      const candidateKeys = new Set(pruneCandidates.map((c) => Number(c.stockId)));
      const pruned = existing.items.filter((it) => candidateKeys.has(Number(it.stockId)));
      if (pruned.length === existing.items.length) return existing; // 无增删，原样返回
      return this.saveChannelHoldingCheck(reviewId, { ...existing, items: pruned });
    }

    // 重建候选并合并：同一 stockId 保留旧行情/AI 建议/人工决策
    const candidates = await this.buildChannelHoldingCandidates(userId);
    const prevMap = new Map((existing?.items || []).map((it) => [Number(it.stockId), it]));
    const items = candidates.map((c) => {
      const prev = prevMap.get(Number(c.stockId));
      if (!prev) return c;
      return {
        ...c,
        price: prev.price ?? null,
        changePct: prev.changePct ?? null,
        dataDate: prev.dataDate ?? null,
        aiSuggest: prev.aiSuggest ?? '',
        aiReason: prev.aiReason ?? '',
        aiAssessment: prev.aiAssessment ?? null,
        // 新增字段独立透传：老缓存无此字段时为 null（前端按「未分析」处理，老字段语义不变）
        aiOutcome: prev.aiOutcome ?? null,
        manualDecision: prev.manualDecision ?? '',
        manualNote: prev.manualNote ?? '',
      };
    });

    // 候选集合是否变化（有新增或移除）
    const prevIds = new Set((existing?.items || []).map((it) => Number(it.stockId)));
    const changed = !existing
      || prevIds.size !== items.length
      || items.some((it) => !prevIds.has(Number(it.stockId)));

    let status: ChannelHoldingCheckStatus;
    if (items.length === 0) {
      status = 'CONFIRMED';
    } else if (!changed) {
      status = existing?.status ?? 'PENDING';
    } else if (items.every((it) => Boolean(String(it.manualDecision || '').trim()))) {
      // 仅移除且剩余项均有决策：维持原状态（CONFIRMED 依旧成立）
      status = existing?.status ?? 'PENDING';
    } else {
      // 有新增未决策项：已有 AI 结果 → AI_DONE（可直接人工确认并重确认），否则 PENDING
      status = items.some((it) => it.aiSuggest) ? 'AI_DONE' : 'PENDING';
    }

    return this.saveChannelHoldingCheck(reviewId, {
      status,
      updatedAt: this.nowIso(),
      items,
    });
  }

  /**
   * 启动渠道商持仓检查 AI 任务（异步启动器，立即返回）
   * 幂等：进程内任务真实在跑（runningAiTasks）时直接返回当前进度，不重复启动；
   * DB 中的 AI_RUNNING 若进程内无任务，视为进程重启后的僵尸状态，先恢复（recoverZombieChannelCheck）再启动
   * 实际串行 AI 循环由 executeChannelHoldingAiTask 在后台执行，进度边跑边写库，前端通过 GET 轮询
   */
  async runChannelHoldingCheckAi(userId: number, reviewId: number, opts?: { force?: boolean }) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) throw new Error('复盘记录不存在');

    let check = this.asChannelHoldingCheck(review.channelHoldingCheck);
    if (!check || check.status === 'PENDING' || !check.items.length) {
      check = await this.getChannelHoldingCheck(userId, reviewId);
    }
    if (!check.items.length) {
      return check;
    }
    // 幂等：仅当进程内任务真实存在时跳过（DB 的 AI_RUNNING 可能是进程重启后的僵尸状态，见 recoverZombieChannelCheck）
    const taskKey = `channel:${reviewId}`;
    if (this.runningAiTasks.has(taskKey)) {
      return check;
    }
    // 僵尸 AI_RUNNING 恢复：进程重启后遗留状态，先恢复再走正常启动流程
    if (check.status === 'AI_RUNNING') {
      check = await this.recoverZombieChannelCheck(reviewId, check);
    }
    // 恢复后已完成（此前所有候选均已产出 AI 结果）→ 直接返回，无需重新跑 AI
    if (check.status === 'AI_DONE' || check.status === 'CONFIRMED') {
      return check;
    }

    check = await this.saveChannelHoldingCheck(reviewId, {
      ...check,
      status: 'AI_RUNNING',
    });

    // fire-and-forget：后台执行串行 AI，失败已在 execute 内落库兜底，这里仅记日志
    this.runningAiTasks.add(taskKey);
    this.executeChannelHoldingAiTask(reviewId, taskKey, [...check.items], userId, opts?.force === true)
      .catch((error: any) => {
        logger.warn(`渠道商持仓检查 AI 后台任务异常: reviewId=${reviewId}, error=${error?.message || error}`);
      });

    return check;
  }

  /** 轻量读取已持久化的渠道商检查（仅 channelHoldingCheck 列），供后台任务落库时以 DB 为成员基准 */
  private async readPersistedChannelCheck(reviewId: number): Promise<ChannelHoldingCheck | null> {
    const db = getDb();
    const rows = await db
      .select({ channelHoldingCheck: reviewRecords.channelHoldingCheck })
      .from(reviewRecords)
      .where(and(eq(reviewRecords.id, reviewId), isNull(reviewRecords.deletedAt)))
      .limit(1);
    return this.asChannelHoldingCheck(rows[0]?.channelHoldingCheck ?? null);
  }

  /** 单项 AI 结果映射（串行与工作流两条路径共用，避免字段口径分叉） */
  private applyChannelHoldingEval(
    items: ChannelHoldingCheckItem[],
    index: number,
    parsed: any,
  ) {
    const item = items[index];
    const aiSuggest = stockEvalService.normalizeChannelHoldingSuggest(String(parsed?.suggest || ''));
    items[index] = {
      ...item,
      // 用 AI 回填名称时先过滤乱码，异常则保留原库表名称（防止新浪 GBK 乱码覆盖）
      stockName: parsed?.name && !isLikelyGarbledName(parsed.name) ? parsed.name : item.stockName,
      price: parsed?.price ?? null,
      changePct: parsed?.changePct ?? null,
      dataDate: parsed?.dataDate || null,
      aiSuggest: aiSuggest || '',
      // 二次兜底：即便模型复刻了提示词示例的占位文案，也不得透出到展示层
      aiReason: stockEvalService.cleanPlaceholderText(parsed?.reason || parsed?.advice || ''),
      aiAssessment: parsed ? { ...parsed } : null,
      // 成功项也显式标记，前端不用「有没有 aiReason」推断成败
      aiOutcome: buildSuccessOutcome(),
      // 保留已有人工决策
      manualDecision: item.manualDecision || '',
      manualNote: item.manualNote || '',
    };
  }

  /**
   * 单项失败映射：错误类别 + 机器可读错误码 + 人类文案
   * 老字段（aiSuggest/aiReason/aiAssessment）保持原语义，仅新增 aiOutcome，不破坏老前端。
   */
  private markChannelHoldingItemFailed(
    items: ChannelHoldingCheckItem[],
    index: number,
    failure: { category: ChannelHoldingFailureCategory; errorCode?: string | null; message?: string },
  ) {
    const message = failure.message || 'AI 分析失败';
    items[index] = {
      ...items[index],
      price: null,
      changePct: null,
      dataDate: null,
      aiSuggest: '',
      aiReason: message,
      aiAssessment: null,
      aiOutcome: buildFailureOutcome({
        category: failure.category,
        errorCode: failure.errorCode ?? null,
        message,
      }),
    };
  }

  /** 后台执行：全量走工作流批量扇出（边跑边写库，供前端轮询进度） */
  private async executeChannelHoldingAiTask(
    reviewId: number,
    taskKey: string,
    items: ChannelHoldingCheckItem[],
    userId: number,
    force = false,
  ) {
    // 本轮已完成股票的 AI 结果（stockId -> 更新项）。
    // 落库以 DB 持久化 items 为成员基准、按 stockId 覆盖 AI 字段：
    // AI 运行期间被移除的股票已从 DB 裁剪掉，若整体覆写内存数组会把它「复活」，故禁止直接写内存数组
    const resultsByStockId = new Map<number, ChannelHoldingCheckItem>();
    /** 边跑边写：以 DB 为成员基准合并本轮已完成结果后落库 */
    const persistProgress = async (status: ChannelHoldingCheckStatus) => {
      const persisted = await this.readPersistedChannelCheck(reviewId);
      // 成员基准以 DB 为准（读不到时才回退内存副本，如 review 已被删除则 update 落空、无副作用）
      const baseItems = persisted ? persisted.items : items;
      const merged = baseItems.map((it): ChannelHoldingCheckItem => {
        const result = resultsByStockId.get(Number(it.stockId));
        if (!result) return it;
        // 人工决策以 DB 为准：AI 运行期间用户可能已保存新决策
        return {
          ...result,
          manualDecision: it.manualDecision ?? '',
          manualNote: it.manualNote ?? '',
        };
      });
      return this.saveChannelHoldingCheck(reviewId, {
        status,
        updatedAt: this.nowIso(),
        items: merged,
      });
    };
    try {
      await this.runChannelHoldingViaWorkflow(reviewId, items, userId, resultsByStockId, force);
      // 批量聚合后一次落库：仍是同一行的同结构 JSON（行数不变，仅更新次数变少）
      await persistProgress('AI_RUNNING');

      await persistProgress('AI_DONE');
    } catch (err: any) {
      await persistProgress('AI_DONE');
      throw err;
    } finally {
      this.runningAiTasks.delete(taskKey);
    }
  }

  /**
   * 工作流路径执行渠道商持仓检查（全量走 channel_holding_v1，无灰度开关）
   * 失败按结构化失败项落库并返回，不再回落串行 legacy 路径。
   */
  private async runChannelHoldingViaWorkflow(
    reviewId: number,
    items: ChannelHoldingCheckItem[],
    userId: number,
    resultsByStockId: Map<number, ChannelHoldingCheckItem>,
    force = false,
  ): Promise<void> {
    const mode = await stockEvalService.resolveChannelHoldingAiMode({ requireEnabled: true });
    const model = await stockEvalService.resolveChannelHoldingAiModel();

    // 当天 15:00 后已成功检查过的股票：跳过 LLM 并复用结果；手动“重新分析”传 force=true 时忽略
    const latestMap = force
      ? new Map<string, StockCheckLatestRow>()
      : await getLatestMap(userId, 'CHANNEL_HOLDING', items.map((it) => it.stockCode));
    let reusedCount = 0;

    // 逐项只读取数 + 拼装（与 legacy 同一函数）；prepared 留在本地用于结果还原与战法落库
    // 单只取数失败不终止整批：记为 DATA_FETCH 失败项，其余项继续扇出
    const preparedList: Array<Awaited<ReturnType<typeof stockEvalService.prepareChannelHoldingWorkflowItem>> | null>
      = new Array(items.length).fill(null);
    const runnableIndexes: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const code = String(items[i]?.stockCode || '').trim();
      const row = latestMap.get(code);
      const reusable = parseReusableResult(row);
      if (!force && row && isCheckFreshForNow(row.validDate) && reusable) {
        // 复用当天结果：只回填 AI 字段，人工决策/备注保留当前复盘
        this.applyChannelHoldingEval(items, i, reusable);
        resultsByStockId.set(Number(items[i].stockId), items[i]);
        reusedCount += 1;
        continue;
      }
      try {
        preparedList[i] = await stockEvalService.prepareChannelHoldingWorkflowItem(
          items[i].stockCode,
          items[i].channelName,
          userId,
          mode,
        );
        runnableIndexes.push(i);
      } catch (error: any) {
        preparedList[i] = null;
        logger.warn(
          `[ai-workflow] 渠道商持仓检查单只取数失败: reviewId=${reviewId}, code=${items[i].stockCode}, error=${error?.message || error}`,
        );
        this.markChannelHoldingItemFailed(items, i, {
          category: 'DATA_FETCH',
          errorCode: 'PREFETCH_FAILED',
          message: error?.message || '取数失败',
        });
        resultsByStockId.set(Number(items[i].stockId), items[i]);
      }
    }
    if (reusedCount > 0) {
      logger.info(
        `[ai-workflow] 渠道商持仓检查跳过已检查: reviewId=${reviewId}, 跳过${reusedCount}只, 待检查${runnableIndexes.length}只`,
      );
    }
    // 全部取数失败/全部命中当天最新：无可扇出项，直接返回（不回落，避免重复取数）
    if (runnableIndexes.length === 0) return;

    let outcome: WorkflowRunOutcome | null = null;
    let thrown: any = null;
    // 每一项是一个 llm 节点调用，按该项模式的真实系数（单角色 1）折算总额
    const channelModeFactor = await resolveModeLlmCallFactor(mode.id);
    try {
      outcome = await runWorkflow({
        workflowKey: CHANNEL_HOLDING_WORKFLOW_KEY,
        userId,
        input: {
          modeId: mode.id,
          modelId: model.id,
          items: runnableIndexes.map((i) => ({
            channelId: items[i].channelId,
            channelName: items[i].channelName,
            stockId: items[i].stockId,
            stockCode: items[i].stockCode,
            stockName: items[i].stockName,
            keyword: items[i].stockCode,
            prompt: preparedList[i]!.prompt,
            // 按项传模型 id：llm 节点 modelFromItem 读取；默认与 run 级一致
            modelId: model.id,
          })),
        },
        bizKey: `channel_holding:${reviewId}`,
        triggerType: 'SCHEDULED',
        // 预检取数：本批次实际可扇出项数 × 模式真实调用系数；不足则 0 次 LLM 直接失败
        expectedLlmCalls: runnableIndexes.length * channelModeFactor.factor,
      });
    } catch (error: any) {
      thrown = error;
      logger.warn(
        `[ai-workflow] 渠道商持仓检查执行异常: reviewId=${reviewId}, error=${error?.message || error}`,
      );
    }

    if (outcome && (outcome.status === 'SUCCESS' || outcome.status === 'PARTIAL')) {
      const output = outcome.output && typeof outcome.output === 'object'
        ? (outcome.output as any)
        : {};
      const outItems = Array.isArray(output.items) ? output.items : [];
      for (let pos = 0; pos < runnableIndexes.length; pos++) {
        const i = runnableIndexes[pos];
        const prepared = preparedList[i]!;
        const outItem = outItems[pos];
        if (!outItem || outItem.ok === false) {
          const err = outItem?.error ?? {};
          this.markChannelHoldingItemFailed(items, i, {
            category: (err.category as ChannelHoldingFailureCategory) || 'LLM_CALL',
            errorCode: err.errorCode != null ? String(err.errorCode) : null,
            message: String(err.message || 'AI 分析失败'),
          });
          resultsByStockId.set(Number(items[i].stockId), items[i]);
          continue;
        }
        try {
          // 回读 llm 节点记录的同一行 ai_mode_runs：parseResult/responseLog 与 legacy 兜底解析同源
          const runRaw = await stockEvalService.loadChannelHoldingRunRaw(outItem.aiModeRunId);
          const evalResult = await stockEvalService.buildChannelHoldingEvalFromRun(
            items[i].stockCode,
            prepared.prepared,
            runRaw.parseResult ?? outItem.data ?? null,
            runRaw.responseLog,
          );
          this.applyChannelHoldingEval(items, i, evalResult.parsed);
          // 成功才登记「当天最新检查」：失败不写，保证可重试
          await markSuccess({
            userId,
            scene: 'CHANNEL_HOLDING',
            stockCode: items[i].stockCode,
            result: evalResult.parsed,
            runId: outcome?.runId ?? null,
          });
          await stockEvalService.persistChannelHoldingSideEffects(userId, prepared.prepared);
        } catch (error: any) {
          logger.warn(
            `渠道商持仓检查 AI 结果还原失败: reviewId=${reviewId}, code=${items[i].stockCode}, error=${error?.message || error}`,
          );
          this.markChannelHoldingItemFailed(items, i, {
            category: 'LLM_CALL',
            errorCode: 'RESULT_RESTORE_FAILED',
            message: error?.message || 'AI 分析失败',
          });
        }
        resultsByStockId.set(Number(items[i].stockId), items[i]);
      }
      return;
    }

    const errorMessage = outcome?.errorMessage ?? String(thrown?.message || '');
    const quotaBlocked = Boolean(outcome?.fallbackBlocked)
      || String(thrown?.errorCode || '') === 'QUOTA_PREFLIGHT_EXCEEDED';

    // fail_fast：整体失败按结构化失败项落库，不再回落串行路径
    const reason = outcome?.fallbackBlocked ?? (quotaBlocked ? 'quota_preflight' : 'fail_fast');
    // 只标记真正参与扇出的项；取数失败项已带自身错误原因，避免被配额文案覆盖
    for (const i of runnableIndexes) {
      this.markChannelHoldingItemFailed(items, i, {
        category: 'QUOTA_BLOCKED',
        errorCode: quotaBlocked
          ? 'QUOTA_PREFLIGHT_EXCEEDED'
          : (outcome?.errorCode != null ? String(outcome.errorCode) : null),
        message: `[${reason}] ${errorMessage || 'AI 分析失败'}`,
      });
      resultsByStockId.set(Number(items[i].stockId), items[i]);
    }
    logger.warn(
      `[ai-workflow] 渠道商持仓检查失败(fail_fast): reviewId=${reviewId}, error=${errorMessage}`,
    );
  }

  /**
   * 保存渠道商持仓检查人工决策；全部确认后 status=CONFIRMED
   * 确认时对标记「不再持有」的股票从渠道商清单软删（复用 channelService.deleteStock）
   */
  async saveChannelHoldingCheckDecisions(
    userId: number,
    reviewId: number,
    body: {
      items?: Array<{
        stockId: number;
        channelId?: number;
        stockCode?: string;
        manualDecision?: string;
        manualNote?: string;
      }>;
      confirm?: boolean;
    },
  ) {
    const review = await this.getReviewById(userId, reviewId);
    if (!review) throw new Error('复盘记录不存在');

    let check = this.asChannelHoldingCheck(review.channelHoldingCheck);
    if (!check) {
      check = await this.getChannelHoldingCheck(userId, reviewId);
    }

    const incoming = Array.isArray(body?.items) ? body.items : [];
    const byId = new Map(incoming.map((it) => [Number(it.stockId), it]));

    const items: ChannelHoldingCheckItem[] = check.items.map((item) => {
      const patch = byId.get(Number(item.stockId));
      if (!patch) return item;
      const manualDecision = this.assertChannelHoldingDecision(patch.manualDecision, '人工决策');
      const next: ChannelHoldingCheckItem = {
        ...item,
        manualDecision: manualDecision || item.manualDecision || '',
        manualNote: patch.manualNote != null ? String(patch.manualNote) : (item.manualNote || ''),
      };
      return next;
    });

    if (items.length === 0) {
      return this.saveChannelHoldingCheck(reviewId, {
        status: 'CONFIRMED',
        updatedAt: this.nowIso(),
        items,
      });
    }

    const allDecided = items.every((it) => Boolean(String(it.manualDecision || '').trim()));
    const wantConfirm = body?.confirm === true;

    if (wantConfirm) {
      if (check.status !== 'AI_DONE' && check.status !== 'CONFIRMED') {
        throw new Error('请先完成渠道商持仓检查的 AI 分析后再确认');
      }
      const undecided = items.filter((it) => !String(it.manualDecision || '').trim());
      if (undecided.length > 0) {
        const names = undecided.map((it) => `${it.stockName}(${it.stockCode})`).join('、');
        throw new Error(`以下渠道商股票尚未确认：${names}`);
      }
      // 确认时：标记「不再持有」的股票从渠道商清单软删（只增不删逻辑交给用户后续在渠道商管理维护）
      const toRemove = items.filter((it) => String(it.manualDecision || '').trim() === '不再持有');
      let removed = 0;
      for (const it of toRemove) {
        try {
          await channelService.deleteStock(userId, it.channelId, it.stockId);
          removed += 1;
        } catch (err: any) {
          logger.warn(
            `渠道商持仓检查移除股票失败: channelId=${it.channelId}, stockId=${it.stockId}, error=${err?.message || err}`,
          );
        }
      }
      if (removed > 0) {
        logger.info(`渠道商持仓检查确认: reviewId=${reviewId}, 移除 ${removed} 只不再持有的股票`);
      }
      return this.saveChannelHoldingCheck(reviewId, {
        status: 'CONFIRMED',
        updatedAt: this.nowIso(),
        items,
      });
    }

    // 未显式 confirm：仅保存草稿决策；若已全部决策且 AI 已完成则升为 CONFIRMED
    let nextStatus = check.status;
    if (check.status === 'AI_RUNNING') {
      nextStatus = 'AI_RUNNING';
    } else if (allDecided && (check.status === 'AI_DONE' || check.status === 'CONFIRMED')) {
      nextStatus = 'CONFIRMED';
    } else if (check.status === 'CONFIRMED' && !allDecided) {
      nextStatus = 'AI_DONE';
    }

    return this.saveChannelHoldingCheck(reviewId, {
      status: nextStatus,
      updatedAt: this.nowIso(),
      items,
    });
  }
}

export const reviewService = new ReviewService();
