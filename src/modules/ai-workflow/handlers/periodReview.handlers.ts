/**
 * 统一周期复盘工作流（period_review_v1）的 rule 节点处理器。
 *
 * 周/月共用同一套链路：period=week|month 由 service 注入 input，驱动时间窗口与统计维度。
 * 与周度复盘一致：取数/统计/事件聚合/落库留在 service 层，工作流内只做纯计算 + LLM，
 * 因此 validate_only / shadow 影子执行不会写任何业务表。
 */
import { ENGINE_ERRORS, WorkflowError, type NodeHandler } from '../types.js';
import { buildAiModeRunOutput } from './weeklyReview.handlers.js';

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

/** 校验 service 预先组装的提示词与 mode/model id，并校验周期参数（不取数、不写库） */
export const periodReviewBuildContextHandler: NodeHandler = async (_node, ctx) => {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const period = String(input.period ?? '').trim();
  if (period !== 'week' && period !== 'month') {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '统一周期复盘入参 period 非法（仅 week|month，须由 service 注入）');
  }
  const prompt = typeof input.input === 'string' ? input.input : '';
  if (!prompt.trim()) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '统一周期复盘入参缺少 input（提示词未组装）');
  }
  if (!positiveInt(input.modeId)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '统一周期复盘入参缺少 modeId（未解析到复盘智能体）');
  }
  if (!positiveInt(input.modelId)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '统一周期复盘入参缺少 modelId（未解析到复盘模型）');
  }
  // 原样透传提示词；modeId/modelId/period 由 llm 节点经 modeFromInput/modelFromInput 从 ctx.input 读取
  return { output: prompt };
};

/** 回读 ai_mode_runs 还原 AiModeRunResult（不写库），与手动接口返回结构一致 */
export const periodReviewNormalizeHandler: NodeHandler = async (_node, ctx) => {
  return { output: await buildAiModeRunOutput(ctx, '周期复盘') };
};