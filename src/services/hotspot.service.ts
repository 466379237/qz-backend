import { eq, and, isNull, desc, inArray } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiModes, aiModels, stockPool, weeklyAnalysisRuns } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { aiModelService } from '../modules/data-analysis/providers/aiModel.provider.js';
import {
  HOTSPOT_AI_MODE_CONFIG_KEY,
  HOTSPOT_AI_MODEL_CONFIG_KEY,
  WEEKLY_ANALYSIS_AI_MODE_CONFIG_KEY,
  WEEKLY_ANALYSIS_AI_MODEL_CONFIG_KEY,
  sysConfigService,
} from './sysConfig.service.js';
import { hotspotSnapshotService } from '../modules/data-fetch/providers/hotspotSnapshot.provider.js';
import { hotspotFetchService } from '../modules/data-fetch/providers/hotspotFetch.provider.js';
import { hotspotPoolSyncService, type HotspotPoolSyncResult } from './hotspotPoolSync.service.js';
import { stockPriceService } from '../modules/data-fetch/providers/stockPrice.provider.js';
import { stockSectorService } from '../modules/data-fetch/providers/stockSector.provider.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { resolveModeLlmCallFactor } from '../modules/ai-workflow/llmCallFactor.js';
import {
  HOTSPOT_QUERY_WORKFLOW_KEY,
  PERIOD_REVIEW_WORKFLOW_KEY,
} from '../modules/ai-workflow/rollout.service.js';
import { computeWatchlistPeriodStats, buildWatchlistStatsBlock } from '../modules/data-analysis/providers/business/watchlistPeriodStats.provider.js';
import { aggregateReviewEvents, buildForwardEventsBlock, type ReviewEventsResult } from '../modules/data-analysis/providers/business/reviewEvents.provider.js';
import type { ReviewPeriod } from '../utils/tradingDays.js';
import { HOTSPOT_POOL_NOTE, resolveHotspotTradeDate } from '../modules/ai-workflow/hotspotQueryText.js';
import { logger } from '../utils/logger.js';
import type { AiModeRunResult } from '../types/index.js';

/** 配置为空时按名称回退的热点模式名 */
const LEGACY_HOTSPOT_MODE_NAME = '热点风向查询';

/** 配置为空时按名称回退的周分析模式名 */
const LEGACY_WEEKLY_ANALYSIS_MODE_NAME = '周分析';

/**
 * 周度复盘工作流幂等命中（同一 idemKey 已有 run）
 * 用异常而不是返回值传递，是为了让 queryWeeklyAnalysis 的返回结构保持不变（手动接口零契约变更）。
 */
export class WeeklyReviewReplayError extends Error {
  constructor(message = '周度复盘工作流幂等命中，本次跳过') {
    super(message);
    this.name = 'WeeklyReviewReplayError';
  }
}

/**
 * 周分析固定输出 JSON 结构（前端按此模板渲染，字段缺失显示「暂无法确认」）
 * 说明：所有字段尽量给出值；无数据时字符串写 ""、数字数组写 []，禁止编造行情数字。
 */
const PERIOD_REVIEW_JSON_SCHEMA = `{
  "period": "week|month",
  "reportDate": "2026-08-13",
  "periodRange": { "start": "2026-08-10", "end": "2026-08-14" },
  "decisionSummary": {
    "direction": "看多|看空|震荡",
    "riskLevel": "高|中|低",
    "suggestedPosition": "50%",
    "coreRange": "上证 3200~3280",
    "leadingSector": "领涨方向",
    "avoidSector": "回避方向"
  },
  "hotspotSectors": {
    "overview": "全市场热点板块/题材梳理（指数涨跌/成交额/涨跌比/情绪阶段，缺失写暂无法确认）",
    "topSectors": [ { "name": "板块名", "code": "板块代码", "changePct": "+5.2%", "theme": "题材", "logic": "驱动逻辑" } ],
    "rotation": "板块轮动/题材切换"
  },
  "watchlistStats": {
    "summary": "自选池整体表现概述",
    "stocks": [ { "code": "000063", "name": "中兴通讯", "periodReturn": "+5.2%", "volatility": "2.1%", "maxDrawdown": "3.4%", "vsMarket": "强于大盘", "comment": "点评" } ],
    "comparison": "横向对比结论"
  },
  "forwardEvents": {
    "trackingDirection": "后续核心跟踪方向",
    "focusTargets": [ { "code": "000063", "name": "中兴通讯", "reason": "关注理由" } ]
  },
  "stockScores": [
    { "code": "000063", "name": "中兴通讯",
      "trend": 7.0, "valuation": 6.5, "capital": 7.5, "catalyst": 6.0, "risk": 6.5,
      "total": 6.75, "rating": "积极关注" }
  ],
  "nextPeriodStrategy": {
    "positionRatio": "持仓比例",
    "attackDirection": "进攻方向",
    "defenseDirection": "防御方向",
    "keyObservations": ["关键观察点1", "关键观察点2"]
  }
}`;

/** 单股投资价值判断系统提示（覆盖模式默认提示，仍走常用设置的模式 id / 模型） */
const STOCK_ANALYSIS_SYSTEM_PROMPT = `你是热点推荐股投资价值判断助手。
根据用户给出的板块与股票行情字段，判断该股当前是否值得投资。
硬性约束：
1. 输出 1～3 句中文白话，首句必须给出明确结论，且只能是以下三者之一：「值得投资」「观望」「暂不值得投资」。
2. 禁止复述板块整体涨幅、禁止写「领涨板块」「资金关注度较高」等同板块套话。
3. 必须结合该股自身字段（涨跌幅、现价、成交量、数据日期等）给出 1 个差异化理由；不同股票理由不得雷同。
4. 禁止编造现价、涨跌幅、成交量、数据日期；只能使用用户消息中的数字；缺项写「暂无法确认」。
5. 只点评这一只股票，不要扩写其它标的或编造成分股。
6. 只给参考，不替用户做最终买卖决定。
7. 优先输出 JSON：{"analysis":"值得投资。理由：..."}；若无法 JSON，则只输出点评正文。`;

export type HotspotPeriod = 'today' | 'week' | 'month';

export interface HotspotAiQueryDto {
  period?: HotspotPeriod;
  question?: string;
}

/**
 * 热点风向 AI 查询服务
 * 读取常用配置中的模式 / 模型，查询前实时拉最新行情，再调用 aiModeService.run
 */
export class HotspotService {
  /** 解析热点风向 智能体 */
  async resolveHotspotAiMode(options?: { requireEnabled?: boolean }) {
    const requireEnabled = options?.requireEnabled !== false;
    const db = getDb();

    const cfg = await sysConfigService.getByKey(HOTSPOT_AI_MODE_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && cfg.configValue) {
      const modeId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modeId) && modeId > 0) {
        const [mode] = await db
          .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
          .from(aiModes)
          .where(and(eq(aiModes.id, modeId), isNull(aiModes.deletedAt)))
          .limit(1);
        if (mode) {
          if (requireEnabled && !mode.enabled) {
            throw new Error(`热点风向智能体「${mode.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
          }
          return mode;
        }
      }
    }

    const [legacy] = await db
      .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
      .from(aiModes)
      .where(and(eq(aiModes.modeName, LEGACY_HOTSPOT_MODE_NAME), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!legacy) {
      throw new Error('未配置热点风向智能体，请在常用设置中选择，或先创建「热点风向查询」智能体');
    }
    if (requireEnabled && !legacy.enabled) {
      throw new Error(`热点风向智能体「${legacy.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
    }
    return legacy;
  }

  /** 解析热点风向大模型：配置优先，否则全局默认启用模型 */
  async resolveHotspotAiModel() {
    const db = getDb();
    const cfg = await sysConfigService.getByKey(HOTSPOT_AI_MODEL_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && String(cfg.configValue || '').trim()) {
      const modelId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modelId) && modelId > 0) {
        const [model] = await db
          .select()
          .from(aiModels)
          .where(and(eq(aiModels.id, modelId), isNull(aiModels.deletedAt)))
          .limit(1);
        if (!model) {
          throw new Error('热点风向AI模型不存在或已删除，请在常用设置中重新选择');
        }
        if (!model.enabled) {
          throw new Error(`热点风向AI模型「${model.modelName}」已停用，请在常用设置中切换`);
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

  /** 解析周分析 智能体：配置优先，否则按名称回退 */
  async resolveWeeklyAnalysisAiMode(options?: { requireEnabled?: boolean }) {
    const requireEnabled = options?.requireEnabled !== false;
    const db = getDb();

    const cfg = await sysConfigService.getByKey(WEEKLY_ANALYSIS_AI_MODE_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && cfg.configValue) {
      const modeId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modeId) && modeId > 0) {
        const [mode] = await db
          .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
          .from(aiModes)
          .where(and(eq(aiModes.id, modeId), isNull(aiModes.deletedAt)))
          .limit(1);
        if (mode) {
          if (requireEnabled && !mode.enabled) {
            throw new Error(`周分析智能体「${mode.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
          }
          return mode;
        }
      }
    }

    const [legacy] = await db
      .select({ id: aiModes.id, modeName: aiModes.modeName, enabled: aiModes.enabled })
      .from(aiModes)
      .where(and(eq(aiModes.modeName, LEGACY_WEEKLY_ANALYSIS_MODE_NAME), isNull(aiModes.deletedAt)))
      .limit(1);
    if (!legacy) {
      throw new Error('未配置周分析智能体，请在常用设置中选择，或先创建「周分析」智能体');
    }
    if (requireEnabled && !legacy.enabled) {
      throw new Error(`周分析智能体「${legacy.modeName}」已停用，请在常用设置中切换为启用中的智能体`);
    }
    return legacy;
  }

  /** 解析周分析大模型：配置优先，否则全局默认启用模型 */
  async resolveWeeklyAnalysisAiModel() {
    const db = getDb();
    const cfg = await sysConfigService.getByKey(WEEKLY_ANALYSIS_AI_MODEL_CONFIG_KEY);
    if (cfg && !cfg.deletedAt && cfg.enabled !== false && String(cfg.configValue || '').trim()) {
      const modelId = parseInt(String(cfg.configValue), 10);
      if (Number.isFinite(modelId) && modelId > 0) {
        const [model] = await db
          .select()
          .from(aiModels)
          .where(and(eq(aiModels.id, modelId), isNull(aiModels.deletedAt)))
          .limit(1);
        if (!model) {
          throw new Error('周分析AI模型不存在或已删除，请在常用设置中重新选择');
        }
        if (!model.enabled) {
          throw new Error(`周分析AI模型「${model.modelName}」已停用，请在常用设置中切换`);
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

  /** 构造周分析用户提问（附带周度权威快照，强制固定 JSON 输出，保证前端固定模板可渲染） */
  buildPeriodReviewUserInput(
    dto: { question?: string },
    period: ReviewPeriod,
    blocks: { statsBlock: string; eventsBlock: string },
    options?: { dataSource?: 'live' | 'stale_snapshot'; liveError?: string },
  ): string {
    const periodLabel = period === 'week' ? '本周' : '本月';
    const nextLabel = period === 'week' ? '下周' : '下月';
    const question = dto.question && String(dto.question).trim()
      ? `用户补充问题：${String(dto.question).trim()}`
      : '';
    const instruction = [
      `请基于以上【权威行情数据】与下方【自选池统计】【未来事件】完成${periodLabel} A 股统一复盘与${nextLabel}策略报告，只输出一个合法 JSON 对象：`,
      '1. 决策摘要：方向（看多/看空/震荡）+ 风险等级（高/中/低）+ 建议仓位 + 核心区间 + 领涨/回避方向；',
      '2. 热点板块/题材（hotspotSectors）：全市场热点梳理 overview + topSectors（名称/代码/区间涨跌幅/题材/逻辑）+ 轮动 rotation，以权威块为准；',
      '3. 自选池个股统计（watchlistStats）：基于【自选池统计】给出 summary + 逐股点评 stocks（收益/波动/回撤/相对大盘/comment）+ 横向对比 comparison，数字严格以统计块为准；',
      '4. 未来事件与跟踪（forwardEvents）：基于【未来事件】给出 trackingDirection（核心跟踪方向）+ focusTargets（关注标的及理由）；events/suggestedEvents 由服务端注入，无需你填写；',
      '5. 个股综合评分（stockScores）：5 维得分（趋势25%/估值20%/资金20%/催化15%/风险20%）+ 加权总分（合格线 6.0）+ 评级；',
      '6. 操作策略（nextPeriodStrategy）：持仓比例、进攻方向、防御方向、关键观察点列表。',
      '输出要求：',
      '- 严格按以下 JSON 结构输出（含全部字段，缺失写空字符串或空数组）：',
      PERIOD_REVIEW_JSON_SCHEMA,
      `- period 固定填 "${period}"；periodRange 填回顾窗口起止；`,
      '- 禁止输出 Markdown、禁止在 JSON 前后附加任何文字或代码块围栏，必须只输出一个合法 JSON 对象；',
      '- 行情/统计数字严格以权威块为准，禁止编造；条数一律以权威区块为准，不得凑数补齐虚构标的；',
      '- 回复使用简体中文；行情须标注权威区块中的快照/拉取时间（写入 reportDate）；',
      '- 免责声明「仅供参考，不构成投资建议」不必写入 JSON，前端固定展示。',
    ].join('\n');
    const composed = [instruction, blocks.statsBlock, blocks.eventsBlock, question].filter(Boolean).join('\n\n');
    // enrichUserInput 前置注入对应周期的热点权威块（内容 A）
    return hotspotSnapshotService.enrichUserInput(composed, period, options);
  }

  /**
   * 执行统一周期复盘（周/月共用）：刷新周期数据 → 注入热点/自选池统计/未来事件三块 → 调统一工作流。
   *
   * 仅靠 period=week|month 切换时间窗口与统计维度，数据采集/分析/输出/存储完全共用。
   * 切换边界只包住「调 LLM」这一步：数据刷新/统计/事件聚合/落库仍在本 service，
   * 工作流内只有 rule(纯计算) + llm，无写副作用，影子执行不会写业务表。
   * @param options.idemKey 仅定时路径传：同日重复触发命中引擎幂等直接跳过，避免二次计费
   */
  async queryPeriodReview(
    userId: number,
    dto: { period?: ReviewPeriod; question?: string },
    options?: { idemKey?: string; triggerType?: 'MANUAL' | 'API' | 'SCHEDULED' },
  ) {
    const period: ReviewPeriod = dto.period === 'month' ? 'month' : 'week';
    const mode = await this.resolveWeeklyAnalysisAiMode({ requireEnabled: true });
    const model = await this.resolveWeeklyAnalysisAiModel();

    const refresh = await hotspotFetchService.refreshForAiQuery(period);
    // 内容 B：自选池区间统计（周/月同一算法）
    const stats = await computeWatchlistPeriodStats(userId, period);
    // 内容 C：事件多源聚合 + 去重 + 候选补齐（确定性结果，稍后覆盖进报告）
    const eventsResult = await aggregateReviewEvents(userId, period);
    const input = this.buildPeriodReviewUserInput(
      dto,
      period,
      { statsBlock: buildWatchlistStatsBlock(stats), eventsBlock: buildForwardEventsBlock(eventsResult) },
      { dataSource: refresh.dataSource, liveError: refresh.liveError },
    );

    // 全量走工作流（period_review_v1），失败直接抛错（fail_fast）
    const outcome = await this.runPeriodReviewWorkflow(
      userId,
      { modeId: mode.id, modelId: model.id, input, period },
      options,
    );
    if (outcome.replay) {
      throw new WeeklyReviewReplayError();
    }
    if (!outcome.ok || !outcome.data) {
      const msg = outcome.errorMessage || '统一周期复盘工作流执行失败';
      logger.warn(`[hotspot] 周期复盘工作流失败（fail_fast, period=${period}）: ${msg}`);
      throw new Error(outcome.fallbackBlocked ? `[${outcome.fallbackBlocked}] ${msg}` : msg);
    }
    const result: AiModeRunResult = outcome.data;
    // 去重事件与候选补齐以 service 确定性计算为准，不依赖 LLM 复述
    this.mergeEventsIntoResult(result, eventsResult, period, { start: stats.start, end: stats.end });

    return {
      period,
      dataFetchedAt: refresh.dataFetchedAt,
      dataSource: refresh.dataSource,
      liveError: refresh.liveError || null,
      usedAiMode: { id: mode.id, modeName: mode.modeName },
      usedAiModel: { id: model.id, modelName: model.modelName },
      result,
    };
  }

  /** 兼容旧调用方：周分析 = 统一复盘 period=week */
  async queryWeeklyAnalysis(
    userId: number,
    dto: HotspotAiQueryDto,
    options?: { idemKey?: string; triggerType?: 'MANUAL' | 'API' | 'SCHEDULED' },
  ) {
    return this.queryPeriodReview(userId, { period: 'week', question: dto.question }, options);
  }

  /** 把确定性事件聚合结果覆盖进报告 parseResult.forwardEvents（保留 LLM 的 trackingDirection/focusTargets） */
  private mergeEventsIntoResult(
    result: AiModeRunResult,
    eventsResult: ReviewEventsResult,
    period: ReviewPeriod,
    range: { start: string; end: string },
  ): void {
    const parse = (result.parseResult ?? null) as Record<string, any> | null;
    if (!parse || typeof parse !== 'object') return;
    parse.period = period;
    parse.periodRange = range;
    const fe = parse.forwardEvents && typeof parse.forwardEvents === 'object' ? parse.forwardEvents : {};
    fe.events = eventsResult.events;
    fe.suggestedEvents = eventsResult.suggestedEvents;
    parse.forwardEvents = fe;
    result.parseResult = parse;
  }

  /** 调 period_review_v1（rule → llm → rule），返回归一化后的 AiModeRunResult；period 随入参注入 */
  private async runPeriodReviewWorkflow(
    userId: number,
    input: { modeId: number; modelId: number; input: string; period: ReviewPeriod },
    options?: { idemKey?: string; triggerType?: 'MANUAL' | 'API' | 'SCHEDULED' },
  ): Promise<{
    ok: boolean;
    replay: boolean;
    runId?: number;
    data?: AiModeRunResult;
    errorMessage?: string;
    fallbackBlocked?: 'quota_exceeded' | 'quota_preflight' | null;
  }> {
    try {
      // 1 个 llm 节点按模式真实调用次数（多角色 = 角色数+1）预检
      const modeFactor = await resolveModeLlmCallFactor(input.modeId);
      const outcome = await runWorkflow({
        workflowKey: PERIOD_REVIEW_WORKFLOW_KEY,
        userId,
        triggerType: options?.triggerType ?? 'API',
        input,
        idemKey: options?.idemKey ?? null,
        bizKey: options?.idemKey ?? null,
        expectedLlmCalls: modeFactor.factor,
      });
      if (outcome.idempotentReplay) return { ok: false, replay: true };
      if (outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') {
        return {
          ok: false,
          replay: false,
          runId: outcome.runId,
          errorMessage: outcome.errorMessage || `工作流状态 ${outcome.status}`,
          fallbackBlocked: outcome.fallbackBlocked ?? null,
        };
      }
      const output = (outcome.output ?? null) as Record<string, any> | null;
      const result = output?.result;
      if (!result || typeof result !== 'object') {
        return { ok: false, replay: false, runId: outcome.runId, errorMessage: '工作流未返回归一化结果' };
      }
      return { ok: true, replay: false, data: result as AiModeRunResult };
    } catch (e: any) {
      return { ok: false, replay: false, errorMessage: e?.message || String(e) };
    }
  }

  /** 构造用户提问（附带权威快照，保证条数与涨跌幅与落盘数据一致） */
  buildUserInput(
    dto: HotspotAiQueryDto,
    options?: { dataSource?: 'live' | 'stale_snapshot'; liveError?: string },
  ): string {
    const period = dto.period || 'today';
    const periodLabel = period === 'week' ? '本周' : period === 'month' ? '本月' : '今天';
    const question = dto.question && String(dto.question).trim()
      ? `周期：${periodLabel}（${period}）\n用户问题：${String(dto.question).trim()}`
      : [
          `请按「${periodLabel}」周期完成热点风向查询：`,
          '1. 给出涨幅前10个板块（名称+涨跌幅），说明排名口径；条数以【权威行情数据】为准；',
          '2. 对涨幅前4个板块，各推荐股票与相关ETF（代码、名称、涨跌幅）；条数以快照为准，缺 ETF 勿编造；',
          '3. 若快照已有 stocks[].analysis，可引用，勿改写行情数字；',
          '4. 中文回复，并在末尾尽量附上约定结构的 JSON。',
        ].join('\n');
    return hotspotSnapshotService.enrichUserInput(question, period, options);
  }

  /** 拉取权威实时行情字段，失败时对应项写 null */
  private async buildStockQuoteLines(stockCode: string): Promise<string[]> {
    try {
      const quote = await stockPriceService.getRealtimeQuote(stockCode);
      return [
        '【权威实时行情】',
        `现价：${quote.price}`,
        `涨跌幅：${quote.changePct}%`,
        `成交量：${quote.volumeText || quote.volume || 'null'}`,
        `数据日期：${quote.dataDate || 'null'}`,
      ];
    } catch (e: any) {
      logger.warn(`[hotspot:stockAnalysis] 实时行情获取失败 ${stockCode}: ${e?.message || e}`);
      return [
        '【权威实时行情】',
        '现价：null',
        '涨跌幅：null',
        '成交量：null',
        '数据日期：null',
      ];
    }
  }

  /**
   * 构造热点风向工作流入参（service 侧的网络 / 文件操作全部在这里完成）
   *
   * 为什么必须预取：
   *   1) 逐股提示词依赖实时行情（东财），写节点事务内绝不允许打网络；
   *   2) industry 只能来自上游（本地股池已有值 / 新代码才查东财板块），事务内零网络；
   *   3) 交易日取快照 fetchedAt 的日期，保证「同交易日」幂等口径稳定。
   */
  private async prepareHotspotQueryWorkflowInput(
    userId: number,
    period: HotspotPeriod,
    dto: HotspotAiQueryDto,
    refresh: { dataFetchedAt?: string | null; dataSource?: 'live' | 'stale_snapshot'; liveError?: string },
  ) {
    const bundle = hotspotFetchService.readRecommendBundle();
    const sectors = hotspotFetchService.normalizePeriodRecommends(bundle?.[period]);
    const periodLabel = period === 'week' ? '本周' : period === 'month' ? '本月' : '今天';

    // 展开顺序必须与 hotspotQueryAggregateHandler 一致：板块 → 股票（含重复项，legacy 也是逐条调用）
    const stocks: Array<{ code: string; name: string; sectorName: string; sectorCode: string | null; prompt: string }> = [];
    const poolCandidates: Array<{ code: string; name: string; type: 'STOCK' | 'ETF' }> = [];
    const seen = new Set<string>();

    for (const sector of sectors) {
      for (const stock of sector.stocks) {
        const quoteLines = await this.buildStockQuoteLines(stock.code);
        const pctText = stock.changePct == null ? 'null' : `${stock.changePct}%`;
        const prompt = [
          `周期：${periodLabel}（${period}）`,
          '请判断以下一只热点推荐股票当前是否值得投资（仅此一只）：',
          `板块：${sector.sectorName}${sector.sectorCode ? ` ${sector.sectorCode}` : ''}`,
          `股票代码：${stock.code}`,
          `股票名称：${stock.name}`,
          `推荐涨跌幅：${pctText}`,
          ...quoteLines,
          '要求：首句给出「值得投资/观望/暂不值得投资」结论；只依据上述字段；禁止编造其它行情数字；禁止写板块套话；输出 JSON {"analysis":"..."} 或纯点评正文。',
        ].join('\n');
        stocks.push({
          code: stock.code,
          name: stock.name,
          sectorName: sector.sectorName,
          sectorCode: sector.sectorCode ?? null,
          prompt,
        });
        if (stock.code && stock.name && !seen.has(stock.code)) {
          seen.add(stock.code);
          poolCandidates.push({ code: stock.code, name: stock.name, type: 'STOCK' });
        }
      }
      for (const etf of sector.etfs) {
        if (!etf.code || !etf.name || seen.has(etf.code)) continue;
        seen.add(etf.code);
        poolCandidates.push({ code: etf.code, name: etf.name, type: 'ETF' });
      }
    }

    const industryByCode = await this.resolveHotspotIndustry(userId, poolCandidates);
    const tradeDate = resolveHotspotTradeDate(refresh.dataFetchedAt ?? bundle?.fetchedAt ?? null);
    const mainInput = this.buildUserInput(dto, {
      dataSource: refresh.dataSource,
      liveError: refresh.liveError,
    });

    return { sectors, stocks, industryByCode, tradeDate, periodLabel, mainInput, poolCandidateCount: poolCandidates.length };
  }

  /**
   * industry 取数（事务外）
   *   - 已在股池里的代码不传行业：写节点的 update 分支本来就不改行业，与 legacy 一致；
   *   - 仅对新代码查一次东财板块，失败按 null（legacy 也是失败不阻断创建）。
   */
  private async resolveHotspotIndustry(
    userId: number,
    candidates: Array<{ code: string; name: string; type: 'STOCK' | 'ETF' }>,
  ): Promise<Record<string, string>> {
    const stockCodes = Array.from(new Set(
      candidates.filter((c) => c.type === 'STOCK').map((c) => c.code),
    ));
    if (!stockCodes.length) return {};

    const existingSet = new Set<string>();
    try {
      const db = getDb();
      const rows = await db
        .select({ stockCode: stockPool.stockCode })
        .from(stockPool)
        .where(and(
          eq(stockPool.userId, userId),
          inArray(stockPool.stockCode, stockCodes),
          isNull(stockPool.deletedAt),
        ));
      for (const row of rows) existingSet.add(String(row.stockCode));
    } catch (e: any) {
      logger.warn(`[hotspot:workflow] 查询股池已有代码失败，按全部新代码处理: ${e?.message || e}`);
    }

    const out: Record<string, string> = {};
    for (const code of stockCodes) {
      if (existingSet.has(code)) continue;
      try {
        const names = await stockSectorService.fetchSectorNames(code);
        if (names.length) out[code] = stockSectorService.joinSectorNames(names);
      } catch (e: any) {
        logger.warn(`[hotspot:workflow] 行业获取失败 ${code}: ${e?.message || e}`);
      }
    }
    return out;
  }

  /** 调 hotspot_query_v1（batch 扇出 → 聚合 → 写节点 → 主查询），返回终态 output */
  private async runHotspotQueryWorkflow(
    userId: number,
    input: Record<string, any>,
    options?: { triggerType?: 'MANUAL' | 'API' | 'SCHEDULED'; idemKey?: string },
  ): Promise<{
    ok: boolean;
    replay: boolean;
    status?: string;
    data?: Record<string, any>;
    errorMessage?: string;
    runId?: number;
    runNo?: string;
    llmCalls?: number;
    totalSteps?: number;
    /** 配额类失败：调用方必须直接报错，不能回落 legacy（否则双倍付费） */
    fallbackBlocked?: 'quota_exceeded' | 'quota_preflight' | null;
  }> {
    try {
      // 预检取数：本周期的真实扇出数（stocks 含跨板块重复，与实测 LLM 次数一致）+ 1 次主查询，
      // 再乘模式真实调用系数（单角色 1 / 多角色 角色数+1）。
      // 由 service 传入而不是让引擎推算，因为只有 service 知道本次快照实际有多少只票。
      const modeFactor = await resolveModeLlmCallFactor(input?.modeId);
      const expectedLlmCalls = Array.isArray(input.stocks)
        ? (input.stocks.length + 1) * modeFactor.factor
        : null;
      const outcome = await runWorkflow({
        workflowKey: HOTSPOT_QUERY_WORKFLOW_KEY,
        userId,
        triggerType: options?.triggerType ?? 'API',
        input,
        idemKey: options?.idemKey ?? null,
        bizKey: options?.idemKey ?? null,
        expectedLlmCalls,
      });
      const meta = { runId: outcome.runId, runNo: outcome.runNo, status: outcome.status, llmCalls: outcome.llmCalls, totalSteps: outcome.totalSteps };
      if (outcome.idempotentReplay) return { ok: false, replay: true, ...meta };
      if (outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') {
        return {
          ok: false,
          replay: false,
          ...meta,
          errorMessage: outcome.errorMessage || `工作流状态 ${outcome.status}`,
          fallbackBlocked: outcome.fallbackBlocked ?? null,
        };
      }
      const output = (outcome.output ?? null) as Record<string, any> | null;
      if (!output || typeof output !== 'object') {
        return { ok: false, replay: false, ...meta, errorMessage: '工作流未返回聚合结果' };
      }
      return { ok: true, replay: false, ...meta, data: output };
    } catch (e: any) {
      return { ok: false, replay: false, errorMessage: e?.message || String(e) };
    }
  }

  /**
   * 工作流成功/部分成功后的收尾：回写快照 + 概念板块（股池已由写节点完成）+ 组装 legacy 返回结构
   */
  private async finishHotspotQueryWorkflow(
    userId: number,
    period: HotspotPeriod,
    mode: { id: number; modeName: string },
    model: { id: number; modelName: string },
    refresh: { dataFetchedAt?: string | null; dataSource?: 'live' | 'stale_snapshot'; liveError?: string },
    outcome: { data?: Record<string, any>; runNo?: string; status?: string },
    prepared: { sectors: any[] },
  ) {
    const data = outcome.data || {};
    const recommends = Array.isArray(data.recommends) ? data.recommends : prepared.sectors;

    // 逐股 analysis 回写快照（legacy 是每只写盘，这里合并成一次写，结果一致）
    try {
      const bundle = hotspotFetchService.readRecommendBundle();
      if (bundle) {
        hotspotFetchService.writeRecommendBundle({
          ...bundle,
          [period]: recommends,
          fetchedAt: bundle.fetchedAt,
          source: bundle.source || 'mx-xuangu+mx-data',
        });
      }
    } catch (e: any) {
      logger.warn(`[hotspot:workflow] 分析结果回写快照失败: ${e?.message || e}`);
    }

    const wfPool = (data.poolSync && typeof data.poolSync === 'object') ? data.poolSync : {};
    const poolSync: HotspotPoolSyncResult = {
      conceptsCreated: 0,
      conceptsUpdated: 0,
      conceptStocksAdded: 0,
      poolStocksCreated: Number(wfPool.poolStocksCreated ?? 0),
      poolEtfsCreated: Number(wfPool.poolEtfsCreated ?? 0),
      poolSkipped: Number(wfPool.poolSkipped ?? 0),
      errors: Array.isArray(wfPool.errors) ? [...wfPool.errors] : [],
    };

    // 概念板块仍由 service 同步；股池写已交给写节点，必须 skipPool 避免二次写入
    try {
      const concepts = await hotspotPoolSyncService.syncPeriodRecommends(userId, period, { skipPool: true });
      poolSync.conceptsCreated += concepts.conceptsCreated;
      poolSync.conceptsUpdated += concepts.conceptsUpdated;
      poolSync.conceptStocksAdded += concepts.conceptStocksAdded;
      poolSync.errors.push(...concepts.errors);
    } catch (e: any) {
      poolSync.errors.push(`概念板块同步失败: ${e?.message || e}`);
    }

    if (period === 'today') {
      try {
        const heat = await hotspotPoolSyncService.syncHeatRanking(userId);
        poolSync.conceptsCreated += heat.conceptsCreated;
        poolSync.conceptsUpdated += heat.conceptsUpdated;
        poolSync.errors.push(...heat.errors);
      } catch (e: any) {
        logger.warn(`热度榜概念板块补充失败: ${e?.message || e}`);
      }
    }

    const analysis = (data.stockAnalysis && typeof data.stockAnalysis === 'object') ? data.stockAnalysis : {};

    return {
      period,
      dataFetchedAt: refresh.dataFetchedAt,
      dataSource: refresh.dataSource,
      liveError: refresh.liveError || null,
      stockAnalysis: {
        analyzed: Number(analysis.analyzed ?? 0),
        failed: Number(analysis.failed ?? 0),
        // 只有工作流路径带出失败明细（legacy 只给数量），便于定位「哪只、什么错」
        failures: Array.isArray(analysis.failures) ? analysis.failures : [],
      },
      poolSync,
      recommends,
      usedAiMode: { id: mode.id, modeName: mode.modeName },
      usedAiModel: { id: model.id, modelName: model.modelName },
      result: data.result ?? null,
      workflow: { runNo: outcome.runNo ?? null, status: outcome.status ?? null },
    };
  }

  /** 执行热点风向 AI 查询（先实时拉当前周期，串行分析推荐股，自动落库股池，再注入权威块） */
  async query(
    userId: number,
    dto: HotspotAiQueryDto,
    options?: { triggerType?: 'MANUAL' | 'API' | 'SCHEDULED' },
  ) {
    const period = dto.period || 'today';
    const mode = await this.resolveHotspotAiMode({ requireEnabled: true });
    const model = await this.resolveHotspotAiModel();

    const refresh = await hotspotFetchService.refreshForAiQuery(period);

    // M2 第 1 条：全量走 hotspot_query_v1（逐股扇出 → 聚合 → 股池写 → 主查询）
    // 刷新快照 / 概念板块 / 快照回写仍在 service；失败直接抛错（fail_fast），不回落 legacy。
    const prepared = await this.prepareHotspotQueryWorkflowInput(userId, period, dto, refresh);
    const outcome = await this.runHotspotQueryWorkflow(userId, {
      period,
      periodLabel: prepared.periodLabel,
      tradeDate: prepared.tradeDate,
      sectors: prepared.sectors,
      stocks: prepared.stocks,
      industryByCode: prepared.industryByCode,
      poolNote: HOTSPOT_POOL_NOTE,
      // 逐股提示词与 master 提示均由 service 持有，工作流只负责透传，避免提示词双份漂移
      stockSystemPrompt: STOCK_ANALYSIS_SYSTEM_PROMPT,
      modeId: mode.id,
      modelId: model.id,
      mainInput: prepared.mainInput,
    }, options);
    if (outcome.ok && outcome.data) {
      return this.finishHotspotQueryWorkflow(userId, period, mode, model, refresh, outcome, prepared);
    }
    const msg = outcome.errorMessage || '热点风向工作流执行失败';
    logger.warn(`[hotspot] 热点风向工作流失败（fail_fast）: ${msg}`);
    throw new Error(outcome.fallbackBlocked ? `[${outcome.fallbackBlocked}] ${msg}` : msg);
  }

  /**
   * 周分析结果落库（定时/手动共用）：每用户每天一份——当日已有记录则覆盖更新，保证 latest 语义简单
   * @param out queryWeeklyAnalysis 返回值；传 null 表示生成失败（仅 errorMessage 有效）
   */
  async savePeriodReviewRun(
    userId: number,
    out: Awaited<ReturnType<HotspotService['queryPeriodReview']>> | null,
    options: { source: 'SCHEDULE' | 'MANUAL'; period?: ReviewPeriod; ruleId?: number | null; runTime?: string | null; errorMessage?: string | null },
  ) {
    const period: ReviewPeriod = options.period === 'month' ? 'month' : 'week';
    const db = getDb();
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

    const parseResult = out?.result?.parseResult || null;
    const responseLog = out?.result?.responseLog || null;
    const status = parseResult ? 'DONE' : 'ERROR';
    const errorMessage = options.errorMessage
      || (status === 'ERROR' ? (parseResult ? null : 'AI 未按约定输出 JSON') : null);

    const values = {
      planDate: todayStr as any,
      runTime: options.runTime || null,
      source: options.source,
      period,
      ruleId: options.ruleId || null,
      dataFetchedAt: out?.dataFetchedAt || null,
      dataSource: out?.dataSource || null,
      modeId: out?.usedAiMode?.id || null,
      modeName: out?.usedAiMode?.modeName || null,
      modelId: out?.usedAiModel?.id || null,
      modelName: out?.usedAiModel?.modelName || null,
      report: parseResult,
      rawResult: responseLog,
      status,
      errorMessage: errorMessage || null,
      updatedAt: new Date(),
    };

    // 判重口径：(user_id, plan_date, period)，同日周/月各一份互不覆盖
    const existing = await db
      .select({ id: weeklyAnalysisRuns.id })
      .from(weeklyAnalysisRuns)
      .where(
        and(
          eq(weeklyAnalysisRuns.userId, userId),
          eq(weeklyAnalysisRuns.planDate, todayStr as any),
          eq(weeklyAnalysisRuns.period, period),
          isNull(weeklyAnalysisRuns.deletedAt),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      await db
        .update(weeklyAnalysisRuns)
        .set(values as any)
        .where(eq(weeklyAnalysisRuns.id, existing[0].id));
      logger.info(`周期复盘结果已更新落库: userId=${userId}, date=${todayStr}, period=${period}, source=${options.source}, status=${status}`);
      return existing[0].id;
    }

    const inserted = await db
      .insert(weeklyAnalysisRuns)
      .values({ uuid: generateUuid(), userId, createdAt: new Date(), ...values } as any)
      .$returningId();
    logger.info(`周期复盘结果已新增落库: userId=${userId}, date=${todayStr}, period=${period}, source=${options.source}, status=${status}`);
    return inserted[0]?.id || null;
  }

  /** 兼容旧调用方：周分析落库 = 统一复盘 period=week */
  async saveWeeklyAnalysisRun(
    userId: number,
    out: Awaited<ReturnType<HotspotService['queryWeeklyAnalysis']>> | null,
    options: { source: 'SCHEDULE' | 'MANUAL'; ruleId?: number | null; runTime?: string | null; errorMessage?: string | null },
  ) {
    return this.savePeriodReviewRun(userId, out, { ...options, period: 'week' });
  }

  /** 读取最近一次指定周期的复盘报告（周/月共用存储，按 period 过滤），无记录返回 null */
  async getLatestPeriodReviewRun(userId: number, period: ReviewPeriod = 'week') {
    const db = getDb();
    const rows = await db
      .select()
      .from(weeklyAnalysisRuns)
      .where(
        and(
          eq(weeklyAnalysisRuns.userId, userId),
          eq(weeklyAnalysisRuns.period, period),
          isNull(weeklyAnalysisRuns.deletedAt),
        ),
      )
      .orderBy(desc(weeklyAnalysisRuns.planDate), desc(weeklyAnalysisRuns.createdAt))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    // date 列经驱动可能序列化为 UTC ISO，统一规范化为 YYYY-MM-DD（本地时区）
    const planDateStr =
      row.planDate instanceof Date
        ? `${row.planDate.getFullYear()}-${String(row.planDate.getMonth() + 1).padStart(2, '0')}-${String(row.planDate.getDate()).padStart(2, '0')}`
        : String(row.planDate).slice(0, 10);
    return {
      planDate: planDateStr,
      period: row.period || period,
      source: row.source,
      dataFetchedAt: row.dataFetchedAt,
      dataSource: row.dataSource,
      usedAiMode: row.modeId ? { id: row.modeId, modeName: row.modeName || '' } : null,
      usedAiModel: row.modelId ? { id: row.modelId, modelName: row.modelName || '' } : null,
      report: row.report,
      rawResult: row.rawResult,
      status: row.status,
      errorMessage: row.errorMessage,
      generatedAt: row.createdAt,
    };
  }

  /** 兼容旧调用方：最近周分析 = period=week */
  async getLatestWeeklyAnalysisRun(userId: number) {
    return this.getLatestPeriodReviewRun(userId, 'week');
  }
}

export const hotspotService = new HotspotService();
