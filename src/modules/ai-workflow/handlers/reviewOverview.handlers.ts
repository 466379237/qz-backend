/**
 * 复盘总览链路的 rule 节点（M3 第 1 条）
 *
 * 归属说明：
 *   - 总览不是 1+N：全链路只有 1 个 llm 节点（聚合式总览），N 只是提示词里的持仓行数，
 *     因此不使用 batch；逐股所需的多来源数据仍由 service 在 prepare 阶段拼好（与 legacy 同一份），
 *     rule 节点只做契约校验与透传，不取数、不写库，避免形成巨型 rule。
 *   - 落库（review_records.aiReviewResult）留在 review.provider；本工作流只读，
 *     写节点注册表当前也没有覆盖该语义的 handler。
 */
import type { NodeHandler } from '../types.js';
import { ENGINE_ERRORS, WorkflowError } from '../types.js';
import { buildAiModeRunOutput } from './weeklyReview.handlers.js';

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

/**
 * 上下文构建：service 已完成持仓/行情/板块/事件的取数与提示词拼装，
 * 这里只校验「提示词 + 智能体 + 模型」三件必备入参并原样透传。
 */
export const reviewOverviewBuildContextHandler: NodeHandler = async (_node, ctx) => {
  const input = isPlainObject(ctx.input) ? ctx.input : {};
  const prompt = typeof input.input === 'string' ? input.input : '';
  if (!prompt.trim()) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '复盘总览入参缺少 input（提示词未组装）');
  }
  if (!positiveInt(input.modeId)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '复盘总览入参缺少 modeId（未解析到复盘智能体）');
  }
  if (!positiveInt(input.modelId)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '复盘总览入参缺少 modelId（未解析到 AI 模型）');
  }
  // 原样返回，不做 trim：保持送进 LLM 的文本与 legacy 完全一致
  return { output: prompt };
};

/**
 * 结果归一化：回读 ai_mode_runs 还原 AiModeRunResult（与周度复盘共用实现），
 * 额外附 aiOutcome 结构化成功标识。单链路没有 items 数组，失败由 run 级 errorCode 表达，
 * 因此这里只会产出 SUCCESS；失败项的类别由 service 按 run 错误码映射。
 */
export const reviewOverviewNormalizeHandler: NodeHandler = async (_node, ctx) => {
  const output = await buildAiModeRunOutput(ctx, '复盘总览');
  return { output: { ...output, aiOutcome: { status: 'SUCCESS' } } };
};
