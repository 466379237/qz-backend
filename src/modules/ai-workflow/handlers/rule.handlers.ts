import type { NodeHandler } from '../types.js';
import { placeholderSanitizeHandler, stockEvalAuthorityBackfillHandler, stockEvalBuildContextHandler } from './stockEval.handlers.js';
import { stockEvalDataGuardHandler } from './stockEvalDataGuard.handler.js';
import { outputContractValidateHandler } from './outputContract.handler.js';
import {
  investmentEventBuildContextHandler,
  investmentEventNormalizeHandler,
} from './investmentEvent.handlers.js';
import {
  scheduledAiWatchBuildContextHandler,
  scheduledAiWatchNormalizeHandler,
} from './scheduledAiWatch.handlers.js';
import {
  weeklyReviewBuildContextHandler,
  weeklyReviewNormalizeHandler,
} from './weeklyReview.handlers.js';
import {
  periodReviewBuildContextHandler,
  periodReviewNormalizeHandler,
} from './periodReview.handlers.js';
import {
  hotspotMainInputHandler,
  hotspotPoolSummaryHandler,
  hotspotQueryAggregateHandler,
  hotspotQueryFinalizeHandler,
  hotspotQueryNormalizeHandler,
  hotspotStockPromptHandler,
} from './hotspotQuery.handlers.js';
import {
  watchlistPurchaseAggregateHandler,
  watchlistPurchasePromptHandler,
} from './watchlistPurchase.handlers.js';
import {
  channelHoldingAggregateHandler,
  channelHoldingPromptHandler,
} from './channelHolding.handlers.js';
import {
  reviewOverviewBuildContextHandler,
  reviewOverviewNormalizeHandler,
} from './reviewOverview.handlers.js';
import {
  reviewStockAggregateHandler,
  reviewStockPromptHandler,
} from './reviewStock.handlers.js';
import { reviewMemoContextHandler } from './reviewMemo.handlers.js';
import {
  reviewActiveEtfAggregateHandler,
  reviewActiveEtfBuildContextHandler,
  reviewActiveEtfFetchHoldingsHandler,
} from './reviewActiveEtf.handlers.js';
import { approvalPayloadHandler } from './approvalPayload.handler.js';
import { holdingChangeDirectionHandler } from './holdingChange.handlers.js';
import { holdingReconcileCheckHandler } from './holdingReconcile.handler.js';
import { newTradeInquiryPromptHandler } from './newTradeInquiry.handler.js';
import { techPatternFinalizeHandler, techPatternJudgeHandler } from './techPattern.handlers.js';
import { investmentEventReviewScreenNormalizeHandler } from './investmentEventReview.handlers.js';

/**
 * rule 节点 handler 白名单注册表（拆解 T17~T20）
 *
 * 硬约束：
 *   1) handler 只能在编译期注册进这张表，`ai_workflow_nodes.config` 只能带标量参数；
 *   2) 引擎加载工作流时按 handler_key 反查本表，未注册的 key 直接 2001 HANDLER_NOT_REGISTERED；
 *   3) 引擎还会按 RULE_HANDLER_CONFIG_KEYS 校验 config 键，出现 expression/script 等实现类字段在定义期即拒绝。
 */

const TRUNCATE_LIMIT = 2000;

function safeStringify(value: unknown, limit = TRUNCATE_LIMIT): string {
  try {
    const text = JSON.stringify(value);
    if (!text) return String(value ?? '');
    return text.length > limit ? `${text.slice(0, limit)}...[TRUNCATED]` : text;
  } catch {
    return '[UNSERIALIZABLE]';
  }
}

export const RULE_HANDLERS: Record<string, NodeHandler> = {
  /** 空操作：用于 start→rule(noop)→end 这类连通性验证与占位节点 */
  noop: async () => ({ output: { ok: true } }),

  /** 原样透传上游输出（无上游时透传本次执行入参），便于串联排查 */
  echo: async (_node, ctx) => ({
    output: ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input,
  }),

  /** 文本摘要：把上游输出压成一个短字符串，避免大对象在 trace 里反复放大 */
  digest: async (_node, ctx) => {
    const target = ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;
    return { output: { digest: safeStringify(target, 500) } };
  },

  /** 权威回写：行情 / 股东 / 融资 / 战法 signal+values 以服务端数据覆盖模型输出（实现见 stockEvalAuthority.ts） */
  stockEvalAuthorityBackfill: stockEvalAuthorityBackfillHandler,

  /** 上下文构建：透传 query() 预先拼好的提示词给 llm 节点（不取数、不写库） */
  stockEvalBuildContext: stockEvalBuildContextHandler,

  /** 数据齐全守卫：检查权威快照并有限次重取，补齐结果写 output.dataAuthority（不写库） */
  stockEvalDataGuard: stockEvalDataGuardHandler,

  /** 防占位：检出 → 触发重做；重做用尽仍占位 → 净化置空但不放行 */
  placeholderSanitize: placeholderSanitizeHandler,

  /** 业务输出契约校验：必填/类型/枚举/数组长度/战法维度/持仓口径，失败精确到字段路径 */
  outputContractValidate: outputContractValidateHandler,

  /** M1 投资事件解读：透传 runAiEval 预先拼好的提示词（不取数、不写库） */
  investmentEventBuildContext: investmentEventBuildContextHandler,

  /** M1 投资事件解读：解析归一化 + 权威行情补齐（不写库，落库留在 service） */
  investmentEventNormalize: investmentEventNormalizeHandler,

  /** 复盘事件语义筛选：校验模型返回的事件/板块 ID 并补齐未返回项（不写库） */
  investmentEventReviewScreenNormalize: investmentEventReviewScreenNormalizeHandler,

  /** M1 定时 AI 盯盘：校验 service 预先组装的 userInput 与模板（不取数、不写库） */
  scheduledAiWatchBuildContext: scheduledAiWatchBuildContextHandler,

  /** M1 定时 AI 盯盘：把 LLM 结果整理成 scheduled_ai_runs 落库字段（不写库） */
  scheduledAiWatchNormalize: scheduledAiWatchNormalizeHandler,

  /** M1 热点周度复盘：校验 service 预先组装的提示词与 mode/model id（不取数、不写库） */
  weeklyReviewBuildContext: weeklyReviewBuildContextHandler,

  /** M1 热点周度复盘：回读 ai_mode_runs 还原 AiModeRunResult（不写库） */
  weeklyReviewNormalize: weeklyReviewNormalizeHandler,

  /** 统一周期复盘：校验 service 预先组装的提示词与 mode/model id + period（不取数、不写库） */
  periodReviewBuildContext: periodReviewBuildContextHandler,

  /** 统一周期复盘：回读 ai_mode_runs 还原 AiModeRunResult（不写库） */
  periodReviewNormalize: periodReviewNormalizeHandler,

  /** M2 热点风向查询：逐股提示词透传（batch 容器内，不取数） */
  hotspotStockPrompt: hotspotStockPromptHandler,

  /** M2 热点风向查询：按输入下标聚合逐股点评与股池行（不写库） */
  hotspotQueryAggregate: hotspotQueryAggregateHandler,

  /** M2 热点风向查询：写节点结果 → legacy poolSync 计数（不写库） */
  hotspotPoolSummary: hotspotPoolSummaryHandler,

  /** M2 热点风向查询：主查询提示词透传（不取数） */
  hotspotMainInput: hotspotMainInputHandler,

  /** M2 热点风向查询：回读 ai_mode_runs 还原主查询结果（不写库） */
  hotspotQueryNormalize: hotspotQueryNormalizeHandler,

  /** M2 热点风向查询：终态汇总（不写库） */
  hotspotQueryFinalize: hotspotQueryFinalizeHandler,

  /** M2 关注股购入检查：逐项提示词透传（batch 容器内，不取数） */
  watchlistPurchasePrompt: watchlistPurchasePromptHandler,

  /** M2 关注股购入检查：按下标对齐逐项结果并汇总失败项（不写库） */
  watchlistPurchaseAggregate: watchlistPurchaseAggregateHandler,

  /** M2 渠道商持仓检查：逐项提示词透传（batch 容器内，不取数） */
  channelHoldingPrompt: channelHoldingPromptHandler,

  /** M2 渠道商持仓检查：按下标对齐逐项结果，并给出结构化失败类别（不写库） */
  channelHoldingAggregate: channelHoldingAggregateHandler,

  /** M3 复盘总览：校验 service 预先组装的提示词与 mode/model id（不取数、不写库） */
  reviewOverviewBuildContext: reviewOverviewBuildContextHandler,

  /** M3 复盘总览：回读 ai_mode_runs 还原 AiModeRunResult + 结构化成功标识（不写库） */
  reviewOverviewNormalize: reviewOverviewNormalizeHandler,

  /** M3 复盘逐股：逐项提示词透传（batch 容器内，不取数） */
  reviewStockPrompt: reviewStockPromptHandler,

  /** M3 复盘逐股：按下标对齐逐项结果 + 结构化失败标识（不写库） */
  reviewStockAggregate: reviewStockAggregateHandler,

  /** M4 复盘备忘：把本次相关备忘录拼入复盘提示词（不取数、不写库） */
  reviewMemoContext: reviewMemoContextHandler,

  /** 个人复盘第5环节：识别股池主动ETF（读股池 + 东财基金类型，不写库） */
  reviewActiveEtfBuildContext: reviewActiveEtfBuildContextHandler,

  /** 个人复盘第5环节：逐只 ETF 拉取全部披露持仓并与上一期快照对比（不写库） */
  reviewActiveEtfFetchHoldings: reviewActiveEtfFetchHoldingsHandler,

  /** 个人复盘第5环节：持仓占比/行业分布/关联标的去重汇总（不写库） */
  reviewActiveEtfAggregate: reviewActiveEtfAggregateHandler,

  /** 确认回填：把 approval 的最终载荷转成 { params } 变量，供写节点 inputs 映射 */
  approvalPayload: approvalPayloadHandler,

  /** 个人复盘持股变动：多=正T / 少=反T，组装做T 首腿草稿（不取数、不写库） */
  holdingChangeDirection: holdingChangeDirectionHandler,

  /** 持仓做T对账：快照 + 当日首腿 = 最新持股，输出检查项/异常/风险等级（只读） */
  holdingReconcileCheck: holdingReconcileCheckHandler,

  /** 新增交易询问：按对账差额生成总结与回复示例（只读、0 LLM） */
  newTradeInquiryPrompt: newTradeInquiryPromptHandler,

  /** 通用技术面判断：取日K + 筹码代理 + 指标，输出洗盘结构/破位有效性/洗盘结束五维（只读） */
  techPatternJudge: techPatternJudgeHandler,

  /** 通用技术面判断：权威字段以 rule 为准，仅合并 LLM 叙述（只读） */
  techPatternFinalize: techPatternFinalizeHandler,
};

/**
 * rule handler 允许的 config 键白名单（引擎定义期校验用）。
 * 未在此表登记的 handler 不做键白名单限制，但仍受引擎的「实现类字段」黑名单约束。
 */
export const RULE_HANDLER_CONFIG_KEYS: Record<string, readonly string[]> = {
  noop: [],
  echo: [],
  digest: [],
  stockEvalAuthorityBackfill: [],
  stockEvalBuildContext: [],
  investmentEventBuildContext: [],
  investmentEventNormalize: [],
  investmentEventReviewScreenNormalize: [],
  scheduledAiWatchBuildContext: [],
  scheduledAiWatchNormalize: [],
  weeklyReviewBuildContext: [],
  weeklyReviewNormalize: [],
  periodReviewBuildContext: [],
  periodReviewNormalize: [],
  hotspotStockPrompt: [],
  hotspotQueryAggregate: [],
  hotspotPoolSummary: [],
  hotspotMainInput: [],
  hotspotQueryNormalize: [],
  hotspotQueryFinalize: [],
  watchlistPurchasePrompt: [],
  watchlistPurchaseAggregate: [],
  channelHoldingPrompt: [],
  channelHoldingAggregate: [],
  reviewOverviewBuildContext: [],
  reviewOverviewNormalize: [],
  reviewStockPrompt: [],
  reviewStockAggregate: [],
  reviewMemoContext: [],
  reviewActiveEtfBuildContext: [],
  reviewActiveEtfFetchHoldings: [],
  reviewActiveEtfAggregate: [],
  approvalPayload: [],
  holdingChangeDirection: [],
  holdingReconcileCheck: [],
  newTradeInquiryPrompt: [],
  techPatternJudge: [],
  techPatternFinalize: [],
  placeholderSanitize: ['onPlaceholder', 'maxRedo'],
  stockEvalDataGuard: ['required', 'maxAttempts', 'onIncomplete'],
  outputContractValidate: [
    'requiredKeys',
    'enums',
    'arrayLength',
    'strategyDimensions',
    'holdingContract',
    'skipTypeCheck',
  ],
};

/** rule handler 中文说明（编辑器抽屉「规则说明」展示用，与上方注册表注释一一对应） */
export const RULE_HANDLER_DESCRIPTIONS: Record<string, string> = {
  noop: '空操作：用于 start→rule(noop)→end 这类连通性验证与占位节点',
  echo: '原样透传上游输出（无上游时透传本次执行入参），便于串联排查',
  digest: '文本摘要：把上游输出压成一个短字符串，避免大对象在 trace 里反复放大',
  stockEvalAuthorityBackfill: '权威回写：行情 / 股东 / 融资 / 战法 signal+values 以服务端数据覆盖模型输出',
  stockEvalBuildContext: '上下文构建：透传 query() 预先拼好的提示词给 llm 节点（不取数、不写库）',
  stockEvalDataGuard: '数据齐全守卫：检查行情/股东/融资（可选战法）是否取全，缺哪项补哪项（最多 2 轮，不写库）；配置 required=quote,holder,margin / maxAttempts=2 / onIncomplete=continue|fail',
  placeholderSanitize: '防占位：检出 → 触发重做；重做用尽仍占位 → 净化置空但不放行',
  outputContractValidate: '业务输出契约校验：必填/类型/枚举/数组长度/战法维度/持仓口径，失败精确到字段路径',
  investmentEventBuildContext: '投资事件解读：透传 runAiEval 预先拼好的提示词（不取数、不写库）',
  investmentEventNormalize: '投资事件解读：解析归一化 + 权威行情补齐（不写库，落库留在 service）',
  investmentEventReviewScreenNormalize: '复盘事件语义筛选：校验模型返回的事件/板块 ID 并补齐未返回候选（不写库）',
  scheduledAiWatchBuildContext: '定时 AI 盯盘：校验 service 预先组装的 userInput 与模板（不取数、不写库）',
  scheduledAiWatchNormalize: '定时 AI 盯盘：把 LLM 结果整理成 scheduled_ai_runs 落库字段（不写库）',
  weeklyReviewBuildContext: '热点周度复盘：校验 service 预先组装的提示词与 mode/model id（不取数、不写库）',
  weeklyReviewNormalize: '热点周度复盘：回读 ai_mode_runs 还原 AiModeRunResult（不写库）',
  periodReviewBuildContext: '统一周期复盘：校验 service 预先组装的提示词与 mode/model id + period(week|month)（不取数、不写库）',
  periodReviewNormalize: '统一周期复盘：回读 ai_mode_runs 还原 AiModeRunResult（不写库）',
  hotspotStockPrompt: '热点风向查询：逐股提示词透传（batch 容器内，不取数）',
  hotspotQueryAggregate: '热点风向查询：按输入下标聚合逐股点评与股池行（不写库）',
  hotspotPoolSummary: '热点风向查询：写节点结果 → legacy poolSync 计数（不写库）',
  hotspotMainInput: '热点风向查询：主查询提示词透传（不取数）',
  hotspotQueryNormalize: '热点风向查询：回读 ai_mode_runs 还原主查询结果（不写库）',
  hotspotQueryFinalize: '热点风向查询：终态汇总（不写库）',
  watchlistPurchasePrompt: '关注股购入检查：逐项提示词透传（batch 容器内，不取数）',
  watchlistPurchaseAggregate: '关注股购入检查：按下标对齐逐项结果并汇总失败项（不写库）',
  channelHoldingPrompt: '渠道商持仓检查：逐项提示词透传（batch 容器内，不取数）',
  channelHoldingAggregate: '渠道商持仓检查：按下标对齐逐项结果，并给出结构化失败类别（不写库）',
  reviewOverviewBuildContext: '复盘总览：校验 service 预先组装的提示词与 mode/model id（不取数、不写库）',
  reviewOverviewNormalize: '复盘总览：回读 ai_mode_runs 还原 AiModeRunResult + 结构化成功标识（不写库）',
  reviewStockPrompt: '复盘逐股：逐项提示词透传（batch 容器内，不取数）',
  reviewStockAggregate: '复盘逐股：按下标对齐逐项结果 + 结构化失败标识（不写库）',
  reviewMemoContext: '复盘备忘上下文：把本次相关备忘录拼入复盘提示词（不取数、不写库）',
  reviewActiveEtfBuildContext: '主动ETF：读股池 ETF 并用东财基金类型识别主动ETF（不写库）',
  reviewActiveEtfFetchHoldings: '主动ETF：逐只拉取全部披露持仓（F10→前十大兜底）并与上一期快照对比（不写库）',
  reviewActiveEtfAggregate: '主动ETF：持仓占比/行业分布/关联标的去重汇总（不写库）',
  approvalPayload: '确认回填：读取 approval 的最终载荷并转成 { params }（不取数、不写库）',
  holdingChangeDirection: '持股变动：按净变动正负判断正T/反T，并组装做T 首腿草稿（不取数、不写库）',
  holdingReconcileCheck: '持仓做T对账：上一快照 + 当日正T买入 - 反T卖出 = 最新持股，输出实时性/完整性/依赖/异常检查项与风险等级（只读）',
  newTradeInquiryPrompt: '新增交易询问：按对账差额生成净变动总结与「做几笔」回复示例（只读、0 LLM）',
  techPatternJudge: '通用技术面判断：取日K + 筹码代理 + MACD/BOLL/均线，判定洗盘结构（箱体/下降三角/上升三角/收敛三角）、破位有效性、洗盘结束五维信号（只读、不写库）',
  techPatternFinalize: '通用技术面判断：权威字段（阶段/结构/破位/五维）以规则结果为准，仅合并 LLM 的结论/证据/风险叙述（只读）',
};

export function getRuleHandler(handlerKey: string): NodeHandler | undefined {
  return RULE_HANDLERS[String(handlerKey ?? '').trim()];
}
