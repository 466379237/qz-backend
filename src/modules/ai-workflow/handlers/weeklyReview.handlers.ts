/**
 * 热点周度复盘链路的 rule 节点（M1 第 3 条）
 *
 * 归属说明：
 *   - 触发（手动 HTTP / 每交易日 10:00 定时）留在 controller 与 Job 层，不引入触发器节点；
 *   - 周度数据刷新（会写 hotspots/*.json）与落库（weekly_analysis_runs）留在 service，
 *     工作流内无写副作用，因此影子执行零写业务表；
 *   - 本文件只做「纯计算」：校验入参 → 交给 llm → 把 LLM 结果还原成 AiModeRunResult 形状。
 */
import { aiModeService } from '../../data-analysis/providers/aiMode.provider.js';
import { ENGINE_ERRORS, WorkflowError, type NodeContext, type NodeHandler } from '../types.js';

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

/**
 * 构建上下文：老链路已由 service 完成「刷新周度快照 + enrichUserInput」，这里只做契约校验并透传。
 * 为什么不在这里做 enrich：enrich 依赖的前置 refresh 会写 hotspots/*.json（副作用），
 * 放进工作流会让影子执行也产生文件写入，违背影子零写的前提。
 */
export const weeklyReviewBuildContextHandler: NodeHandler = async (_node, ctx) => {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const prompt = typeof input.input === 'string' ? input.input : '';
  if (!prompt.trim()) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '周度复盘入参缺少 input（提示词未组装）');
  }
  if (!positiveInt(input.modeId)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '周度复盘入参缺少 modeId（未解析到周分析智能体）');
  }
  if (!positiveInt(input.modelId)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '周度复盘入参缺少 modelId（未解析到周分析模型）');
  }
  // 原样返回，不做 trim：保证送进 LLM 的文本与 legacy 完全一致
  return { output: prompt };
};

/**
 * 结果归一化：把 llm 节点输出还原成 aiModeService.run 的返回结构（AiModeRunResult）。
 *
 * 为什么回读 ai_mode_runs：llm 节点只留了 contentDigest（截断 2000 字），
 * 而手动接口会把 result.responseLog / result.run 原样返回给前端；
 * 只有按 aiModeRunId 回读整行，才能保证「输出结构键与字段值」和 legacy 一致。
 */
export const weeklyReviewNormalizeHandler: NodeHandler = async (_node, ctx) => {
  return { output: await buildAiModeRunOutput(ctx, '周度复盘') };
};

/**
 * 把 llm 节点输出还原成 AiModeRunResult 形状（多条链路共用）。
 * label 只用于错误信息前缀，保证各链路失败时能指出是哪条链路。
 */
export async function buildAiModeRunOutput(
  ctx: NodeContext,
  label: string,
): Promise<{ result: Record<string, any>; aiModeRunId: number }> {
  const prev = isPlainObject(ctx.prevOutput) ? ctx.prevOutput : {};
  const aiModeRunId = positiveInt(prev.aiModeRunId);
  if (!aiModeRunId) {
    throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `${label}缺少 aiModeRunId，无法还原 AI 运行记录`);
  }

  const run = await aiModeService.getRunById(aiModeRunId);
  if (!run) {
    throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `${label} AI 运行记录不存在: ${aiModeRunId}`);
  }

  let parseResult: Record<string, any> | null = isPlainObject(prev.data) ? prev.data : null;
  const rawParse = (run as any)?.parseResult;
  if (typeof rawParse === 'string' && rawParse.trim()) {
    try {
      const parsed = JSON.parse(rawParse);
      parseResult = isPlainObject(parsed) ? parsed : parseResult;
    } catch {
      // 落库内容不是合法 JSON 时保持 llm 节点已解析出的对象（可能为 null）
    }
  }

  const result = {
    llmCallCount: Math.max(1, Number(prev.llmCallCount ?? 1) || 1),
    run,
    requestLog: String((run as any)?.requestLog ?? ''),
    responseLog: String((run as any)?.responseLog ?? ''),
    parseResult,
    parseStatus: String((run as any)?.parseStatus ?? prev.parseStatus ?? 'none'),
    errorMessage: (run as any)?.errorMessage ?? null,
  };

  return { result, aiModeRunId };
}
