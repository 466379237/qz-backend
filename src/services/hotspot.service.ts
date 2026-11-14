import { eq, and, isNull, desc, inArray } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiModes, aiModels, stockPool, weeklyAnalysisRuns } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { aiModeService } from '../modules/data-analysis/providers/aiMode.provider.js';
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
import { aiWorkflowRunService } from './aiWorkflowRun.service.js';
import { stockPriceService } from '../modules/data-fetch/providers/stockPrice.provider.js';
import { stockSectorService } from '../modules/data-fetch/providers/stockSector.provider.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { resolveModeLlmCallFactor } from '../modules/ai-workflow/llmCallFactor.js';
import {
  HOTSPOT_QUERY_WORKFLOW_KEY,
  HOTSPOT_WEEKLY_REVIEW_WORKFLOW_KEY,
  resolveHotspotQueryRollout,
  resolveWeeklyReviewRollout,
} from '../modules/ai-workflow/rollout.service.js';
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
const WEEKLY_ANALYSIS_JSON_SCHEMA = `{
  "reportDate": "2026-08-13",
  "decisionSummary": {
    "direction": "看多|看空|震荡",
    "riskLevel": "高|中|低",
    "suggestedPosition": "50%",
    "coreRange": "上证 3200~3280",
    "leadingSector": "领涨方向",
    "avoidSector": "回避方向"
  },
  "fiveDimensions": {
    "marketOverview": "市场概览（指数涨跌/成交额/涨跌比等，缺失写暂无法确认）",
    "weeklyTech": "周线技术（周K/均线/MACD/KDJ/板块轮动）",
    "policyNews": "政策与事件",
    "capitalSentiment": "资金情绪（北向/主力/融资）"
  },
  "bullBearDebate": {
    "bullReasons": ["多头理由1", "多头理由2"],
    "bearReasons": ["空头理由1", "空头理由2"],
    "verdict": "研究主管判决（方向+核心区间）"
  },
  "riskAssessment": {
    "aggressive": "激进派观点",
    "conservative": "保守派观点",
    "neutral": "中性派观点",
    "verdict": "风险主管裁决（综合风险等级+建议仓位）"
  },
  "stockAnalysis": [
    { "code": "000063", "name": "中兴通讯", "tags": "龙头,长期", "priority": "高优",
      "weeklyChange": "+5.2%", "trend": "技术面", "capital": "资金面",
      "catalyst": "催化事件", "judgment": "多空判断", "suggestion": "操作建议" }
  ],
  "stockScores": [
    { "code": "000063", "name": "中兴通讯",
      "trend": 7.0, "valuation": 6.5, "capital": 7.5, "catalyst": 6.0, "risk": 6.5,
      "total": 6.75, "rating": "积极关注" }
  ],
  "nextWeekStrategy": {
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
  buildWeeklyAnalysisUserInput(
    dto: HotspotAiQueryDto,
    options?: { dataSource?: 'live' | 'stale_snapshot'; liveError?: string },
  ): string {
    const question = dto.question && String(dto.question).trim()
      ? `用户补充问题：${String(dto.question).trim()}`
      : '';
    const instruction = [
      '请基于以上【权威行情数据】完成本周 A 股周度复盘与下周策略报告（交易团队模式），只输出一个合法 JSON 对象：',
      '1. 决策摘要：下周方向（看多/看空/震荡）+ 风险等级（高/中/低）+ 建议仓位 + 核心区间 + 领涨/回避方向；',
      '2. 五维数据速览：市场概览 / 周线技术 / 政策与事件 / 资金情绪（以权威块字段为准，缺失写「暂无法确认」）；',
      '3. 市场多空辩论：多头理由列表 / 空头理由列表 / 研究主管判决；',
      '4. 风险评估：激进派 / 保守派 / 中性派 + 风险主管裁决（综合风险等级+建议仓位）；',
      '5. 个股深度分析：对权威块中的推荐股票逐只给出 技术面→资金面→催化事件→多空判断→操作建议，标注标签/优先级；',
      '6. 个股综合评分：5 维得分（趋势25%/估值20%/资金20%/催化15%/风险20%）+ 加权总分（合格线 6.0）+ 评级；',
      '7. 下周操作策略：持仓比例、进攻方向、防御方向、关键观察点列表。',
      '输出要求：',
      '- 严格按以下 JSON 结构输出（含全部字段，缺失写空字符串或空数组）：',
      WEEKLY_ANALYSIS_JSON_SCHEMA,
      '- 禁止输出 Markdown、禁止在 JSON 前后附加任何文字或代码块围栏，必须只输出一个合法 JSON 对象；',
      '- 行情数字严格以权威块为准，禁止编造；条数一律以权威区块为准，不得凑数补齐虚构标的；',
      '- 回复使用简体中文；行情须标注权威区块中的快照/拉取时间（写入 reportDate 或相应字段）；',
      '- 免责声明「仅供参考，不构成投资建议」不必写入 JSON，前端固定展示。',
    ].join('\n');
    return hotspotSnapshotService.enrichUserInput(
      [instruction, question].filter(Boolean).join('\n\n'),
      'week',
      options,
    );
  }

  /**
   * 执行周分析 AI 查询（刷新周度数据 → 注入权威块 → 调周分析模式）
   *
   * M1 第 3 条：LLM 调用可切到 hotspot_weekly_review_v1 工作流。
   * 切换边界只包住「调 LLM」这一步：
   *   - 数据刷新（会写 hotspots/*.json）、提示词组装的 enrich、结果落库仍在本 service；
   *   - 工作流内只有 rule(纯计算) + llm，无写副作用，影子执行不会写业务表。
   * @param options.idemKey 仅定时路径传：同日重复触发时命中引擎幂等直接跳过，避免二次计费
   * @param options.triggerType 运行记录归属（定时/手动）
   */
  async queryWeeklyAnalysis(
    userId: number,
    dto: HotspotAiQueryDto,
    options?: { idemKey?: string; triggerType?: 'MANUAL' | 'API' | 'SCHEDULED' },
  ) {
    const mode = await this.resolveWeeklyAnalysisAiMode({ requireEnabled: true });
    const model = await this.resolveWeeklyAnalysisAiModel();

    const refresh = await hotspotFetchService.refreshForAiQuery('week');
    const input = this.buildWeeklyAnalysisUserInput(dto, {
      dataSource: refresh.dataSource,
      liveError: refresh.liveError,
    });

    let result: AiModeRunResult | null = null;

    const rollout = await resolveWeeklyReviewRollout(userId);
    if (rollout.useWorkflow) {
      const outcome = await this.runWeeklyAnalysisWorkflow(
        userId,
        { modeId: mode.id, modelId: model.id, input },
        options,
      );
      if (outcome.replay) {
        // 同 (workflow, idemKey) 已有 run：本次不再调 LLM，调用方按 SKIP 处理
        throw new WeeklyReviewReplayError();
      }
      if (outcome.ok && outcome.data) {
        result = outcome.data;
      } else {
        const msg = outcome.errorMessage || '周度复盘工作流执行失败';
        logger.warn(`[hotspot] 周度复盘工作流失败，策略=${rollout.fallbackPolicy}: ${msg}`);
        // 配额类失败不回落：legacy 会再花一轮，等于双倍付费
        if (rollout.fallbackPolicy === 'fail_fast' || outcome.fallbackBlocked) {
          throw new Error(outcome.fallbackBlocked ? `[${outcome.fallbackBlocked}] ${msg}` : msg);
        }
        // legacy_on_error：回落前先给 run 打 fallback_used，否则回落次数在库上不可见
        if (outcome.runId) {
          await aiWorkflowRunService.markFallbackUsed(outcome.runId).catch((error: any) => {
            logger.warn(`[ai-workflow] 标记 fallback_used 失败: runId=${outcome.runId}, error=${error?.message || error}`);
          });
        }
        // 落到下面的老路径，行为与迁移前一致
      }
    }

    if (!result) {
      result = await aiModeService.run(mode.id, {
        modelId: model.id,
        input,
      });
    }

    return {
      period: 'week',
      dataFetchedAt: refresh.dataFetchedAt,
      dataSource: refresh.dataSource,
      liveError: refresh.liveError || null,
      usedAiMode: { id: mode.id, modeName: mode.modeName },
      usedAiModel: { id: model.id, modelName: model.modelName },
      result,
    };
  }

  /** 调 hotspot_weekly_review_v1（rule → llm → rule），返回归一化后的 AiModeRunResult */
  private async runWeeklyAnalysisWorkflow(
    userId: number,
    input: { modeId: number; modelId: number; input: string },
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
        workflowKey: HOTSPOT_WEEKLY_REVIEW_WORKFLOW_KEY,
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

  /** 从 AI 运行结果抽取短评文本 */
  private extractStockAnalysis(result: AiModeRunResult): string | null {
    const runStatus = result?.run?.status;
    if (runStatus === 'error' || result.errorMessage) {
      return null;
    }
    const parsed = result.parseResult;
    if (parsed && typeof parsed === 'object') {
      for (const key of ['analysis', 'summary', 'assessment', '点评', '分析']) {
        const v = (parsed as Record<string, unknown>)[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
    }
    let text = String(result.responseLog || '').trim();
    if (!text) return null;
    // 去掉围栏，取纯文本
    text = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj.analysis === 'string' && obj.analysis.trim()) {
        return obj.analysis.trim();
      }
    } catch {
      // 非 JSON，当作正文
    }
    return text || null;
  }

  /**
   * 行情推荐落盘后：按常用设置中的热点模式/模型，对推荐股票逐只串行写 analysis
   */
  async enrichRecommendAnalysis(period: HotspotPeriod): Promise<{
    analyzed: number;
    failed: number;
    usedAiMode: { id: number; modeName: string };
    usedAiModel: { id: number; modelName: string };
  }> {
    const mode = await this.resolveHotspotAiMode({ requireEnabled: true });
    const model = await this.resolveHotspotAiModel();
    const bundle = hotspotFetchService.readRecommendBundle();
    if (!bundle) {
      throw new Error('推荐快照不存在，无法进行股票分析');
    }

    const periodLabel = period === 'week' ? '本周' : period === 'month' ? '本月' : '今天';
    const items = hotspotFetchService.normalizePeriodRecommends(bundle[period]);
    let analyzed = 0;
    let failed = 0;

    for (const sector of items) {
      for (const stock of sector.stocks) {
        logger.info(
          `[hotspot:stockAnalysis] 串行分析 ${period} ${sector.sectorName}(${sector.sectorCode || '-'}) ${stock.code} ${stock.name}`,
        );
        const quoteLines = await this.buildStockQuoteLines(stock.code);
        const pctText = stock.changePct == null ? 'null' : `${stock.changePct}%`;
        const input = [
          `周期：${periodLabel}（${period}）`,
          `请判断以下一只热点推荐股票当前是否值得投资（仅此一只）：`,
          `板块：${sector.sectorName}${sector.sectorCode ? ` ${sector.sectorCode}` : ''}`,
          `股票代码：${stock.code}`,
          `股票名称：${stock.name}`,
          `推荐涨跌幅：${pctText}`,
          ...quoteLines,
          '要求：首句给出「值得投资/观望/暂不值得投资」结论；只依据上述字段；禁止编造其它行情数字；禁止写板块套话；输出 JSON {"analysis":"..."} 或纯点评正文。',
        ].join('\n');

        try {
          const result = await aiModeService.run(mode.id, {
            modelId: model.id,
            input,
            skillIds: [],
            systemPrompt: STOCK_ANALYSIS_SYSTEM_PROMPT,
            skipSnapshotEnrich: true,
          });
          const analysis = this.extractStockAnalysis(result);
          stock.analysis = analysis;
          if (analysis) analyzed += 1;
          else failed += 1;
        } catch (e: any) {
          failed += 1;
          stock.analysis = null;
          logger.warn(
            `[hotspot:stockAnalysis] 失败 ${stock.code}: ${e?.message || e}`,
          );
        }

        // 每只写盘，便于长任务中断后保留部分结果
        const nextBundle = {
          ...bundle,
          [period]: items,
          fetchedAt: bundle.fetchedAt,
          source: bundle.source || 'mx-xuangu+mx-data',
        };
        hotspotFetchService.writeRecommendBundle(nextBundle);
      }
    }

    logger.info(
      `[hotspot:stockAnalysis] 完成 ${period} analyzed=${analyzed} failed=${failed} mode=${mode.modeName} model=${model.modelName}`,
    );
    return {
      analyzed,
      failed,
      usedAiMode: { id: mode.id, modeName: mode.modeName },
      usedAiModel: { id: model.id, modelName: model.modelName },
    };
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

    // M2 第 1 条：LLM 逐股分析 + 股池写节点可切到 hotspot_query_v1；
    // 刷新快照 / 概念板块 / 快照回写仍在 service，切换边界不影响返给前端的结构。
    const rollout = await resolveHotspotQueryRollout(userId);
    if (rollout.useWorkflow) {
      const prepared = await this.prepareHotspotQueryWorkflowInput(userId, period, dto, refresh);
      if (prepared.poolCandidateCount > 0) {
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
        logger.warn(`[hotspot] 热点风向工作流失败，策略=${rollout.fallbackPolicy}: ${msg}`);
        // 配额类失败（含开跑前预检不足）不回落：legacy 会再花一整轮，等于双倍付费
        if (rollout.fallbackPolicy === 'fail_fast' || outcome.fallbackBlocked) {
          throw new Error(outcome.fallbackBlocked ? `[${outcome.fallbackBlocked}] ${msg}` : msg);
        }
        // legacy_on_error：回落前先给 run 打 fallback_used，否则回落次数在库上不可见
        if (outcome.runId) {
          await aiWorkflowRunService.markFallbackUsed(outcome.runId).catch((error: any) => {
            logger.warn(`[ai-workflow] 标记 fallback_used 失败: runId=${outcome.runId}, error=${error?.message || error}`);
          });
        }
        // 落到下面老路径，行为与迁移前一致
      } else {
        logger.info('[hotspot] 本周期无股池候选（推荐为空），直接走 legacy 路径');
      }
    }

    let stockAnalysis: {
      analyzed: number;
      failed: number;
    } | null = null;
    try {
      const enrich = await this.enrichRecommendAnalysis(period);
      stockAnalysis = { analyzed: enrich.analyzed, failed: enrich.failed };
    } catch (e: any) {
      logger.warn(`推荐股串行分析跳过/失败: ${e?.message || e}`);
    }

    let poolSync: HotspotPoolSyncResult | null = null;
    try {
      poolSync = await hotspotPoolSyncService.syncPeriodRecommends(userId, period);
    } catch (e: any) {
      logger.warn(`热点推荐落库股池失败: ${e?.message || e}`);
      poolSync = {
        conceptsCreated: 0,
        conceptsUpdated: 0,
        conceptStocksAdded: 0,
        poolStocksCreated: 0,
        poolEtfsCreated: 0,
        poolSkipped: 0,
        errors: [e?.message || String(e)],
      };
    }

    // 今日榜额外补充：涨幅前10+跌幅前10 板块进概念板块库（month-sectors 补全，upsert 去重）
    if (period === 'today') {
      try {
        const heatSync = await hotspotPoolSyncService.syncHeatRanking(userId);
        if (poolSync) {
          poolSync.conceptsCreated += heatSync.conceptsCreated;
          poolSync.conceptsUpdated += heatSync.conceptsUpdated;
          poolSync.errors.push(...heatSync.errors);
        }
      } catch (e: any) {
        logger.warn(`热度榜概念板块补充失败: ${e?.message || e}`);
      }
    }

    const input = this.buildUserInput(dto, {
      dataSource: refresh.dataSource,
      liveError: refresh.liveError,
    });
    const result = await aiModeService.run(mode.id, {
      modelId: model.id,
      input,
    });

    const recommendBundle = hotspotFetchService.readRecommendBundle();
    const recommends = hotspotFetchService.normalizePeriodRecommends(
      recommendBundle?.[period],
    );

    return {
      period,
      dataFetchedAt: refresh.dataFetchedAt,
      dataSource: refresh.dataSource,
      liveError: refresh.liveError || null,
      stockAnalysis,
      poolSync,
      recommends,
      usedAiMode: { id: mode.id, modeName: mode.modeName },
      usedAiModel: { id: model.id, modelName: model.modelName },
      result,
    };
  }

  /**
   * 周分析结果落库（定时/手动共用）：每用户每天一份——当日已有记录则覆盖更新，保证 latest 语义简单
   * @param out queryWeeklyAnalysis 返回值；传 null 表示生成失败（仅 errorMessage 有效）
   */
  async saveWeeklyAnalysisRun(
    userId: number,
    out: Awaited<ReturnType<HotspotService['queryWeeklyAnalysis']>> | null,
    options: { source: 'SCHEDULE' | 'MANUAL'; ruleId?: number | null; runTime?: string | null; errorMessage?: string | null },
  ) {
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

    const existing = await db
      .select({ id: weeklyAnalysisRuns.id })
      .from(weeklyAnalysisRuns)
      .where(
        and(
          eq(weeklyAnalysisRuns.userId, userId),
          eq(weeklyAnalysisRuns.planDate, todayStr as any),
          isNull(weeklyAnalysisRuns.deletedAt),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      await db
        .update(weeklyAnalysisRuns)
        .set(values as any)
        .where(eq(weeklyAnalysisRuns.id, existing[0].id));
      logger.info(`周分析结果已更新落库: userId=${userId}, date=${todayStr}, source=${options.source}, status=${status}`);
      return existing[0].id;
    }

    const inserted = await db
      .insert(weeklyAnalysisRuns)
      .values({ uuid: generateUuid(), userId, createdAt: new Date(), ...values } as any)
      .$returningId();
    logger.info(`周分析结果已新增落库: userId=${userId}, date=${todayStr}, source=${options.source}, status=${status}`);
    return inserted[0]?.id || null;
  }

  /** 读取最近一次周分析报告（定时/手动落库结果），无记录返回 null */
  async getLatestWeeklyAnalysisRun(userId: number) {
    const db = getDb();
    const rows = await db
      .select()
      .from(weeklyAnalysisRuns)
      .where(
        and(
          eq(weeklyAnalysisRuns.userId, userId),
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
}

export const hotspotService = new HotspotService();
