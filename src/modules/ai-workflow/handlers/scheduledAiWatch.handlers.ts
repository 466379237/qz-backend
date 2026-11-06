/**
 * 定时 AI 盯盘链路的 rule 节点
 *
 * 归属说明：
 *   - 触发（60s 扫描）留在 Job 层，不引入触发器节点；
 *   - 前置数据刷新（大盘广度 / 热点快照写 JSON）与后置落库（scheduled_ai_runs）留在 service，
 *     工作流内无写副作用，因此影子执行零写业务表；
 *   - 本文件只做「纯计算」：校验入参 → 交给 llm → 把 LLM 结果整理成落库所需字段。
 */
import { ENGINE_ERRORS, WorkflowError, type NodeContext, type NodeExecutionResult } from '../types.js';

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 构建上下文：老链路已由 service 完成「刷新快照 + enrichUserInput」，这里只做契约校验并透传。
 * 为什么不在这里做 enrich：enrich 依赖的前置 refresh 会写 hotspots/*.json（副作用），
 * 放进工作流会让影子执行也产生文件写入，违背影子零写的前提。
 */
export async function scheduledAiWatchBuildContextHandler(
  _node: unknown,
  ctx: NodeContext,
): Promise<NodeExecutionResult> {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const userInput = typeof input.userInput === 'string' ? input.userInput : '';
  if (!userInput.trim()) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '定时盯盘入参缺少 userInput（上下文未组装）');
  }
  if (!String(input.template ?? '').trim()) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '定时盯盘入参缺少 template（AI 提示词模板）');
  }
  // 原样返回，不做 trim：保证送进 LLM 的文本与 legacy 完全一致
  return { output: userInput };
}

/**
 * 结果归一化：把 llm 节点输出整理成 scheduled_ai_runs 需要的字段。
 * 与 legacy 逐字段对齐：direction 取解析结果的 direction，缺失则回落规则名；status 由正文是否为空决定。
 */
export async function scheduledAiWatchNormalizeHandler(
  _node: unknown,
  ctx: NodeContext,
): Promise<NodeExecutionResult> {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const prev = isPlainObject(ctx.prevOutput) ? ctx.prevOutput : {};
  // 与 legacy 一致：落库正文取 trim 后的文本，status 也按 trim 后是否为空判定
  const resultText = String(prev.content ?? '').trim();
  const parsed = isPlainObject(prev.data) ? prev.data : null;
  const direction =
    parsed && typeof parsed.direction === 'string' && parsed.direction.trim()
      ? parsed.direction
      : String(input.ruleName ?? '');
  return {
    output: {
      direction,
      resultText,
      parseResult: parsed,
      status: resultText.trim() ? 'DONE' : 'ERROR',
      modelId: prev.modelId ?? null,
      llmCallCount: Number(prev.llmCallCount ?? 0) || 0,
    },
  };
}
