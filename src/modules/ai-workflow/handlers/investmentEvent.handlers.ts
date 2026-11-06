import { eq } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { aiModeRuns } from '../../../db/schema.js';
import {
  parseAndEnrichInvestmentEventResult,
  type InvestmentEventAiParsed,
} from '../../data-analysis/providers/business/investmentEventNormalize.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeHandler,
} from '../types.js';

/**
 * 投资关注事件解读工作流节点（M1 第 1 条链路）
 *
 * 与 legacy（investmentEvent.service.runAiEval）的关系：
 *   - 提示词由 runAiEval 用 `buildInvestmentEventPrompt` 预先拼好，通过 input.prompt 传入，
 *     本节点只做「透传 + 缺失即拒绝」，不取数、不写库（与 stockEvalBuildContext 同范式）；
 *   - 解析/归一化/行情补齐复用 `parseAndEnrichInvestmentEventResult` 同一份纯函数；
 *   - 落库（investment_events 回写 + syncEventStocks）留在 service，工作流内无写副作用，
 *     因此影子执行天然零写入。
 */

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 上游输出优先；无上游时取本次执行入参 */
function resolveInput(ctx: NodeContext): Record<string, any> {
  const source = ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;
  if (!isPlainObject(source)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '投资事件节点输入不是对象，无法执行');
  }
  return source;
}

/**
 * 上下文构建：把 service 预先拼好的提示词原样交给 llm 节点。
 * 不做 trim —— 必须与 legacy 传给 aiModeService.run 的 input 逐字符一致。
 */
export const investmentEventBuildContextHandler: NodeHandler = async (_node, ctx) => {
  const raw = (ctx.input as Record<string, any>)?.prompt;
  const prompt = typeof raw === 'string' ? raw : '';
  if (!prompt.trim()) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'investmentEventBuildContext 缺少入参 prompt（应由 runAiEval 预先构建上下文）',
    );
  }
  return { output: prompt };
};

/**
 * 结果归一化 + 权威行情补齐。
 * 入参为 llm 节点输出 `{ data, aiModeRunId, contentDigest }`：
 *   - 优先用 data（parseResult 对象）；
 *   - data 为空时按 aiModeRunId 回读 ai_mode_runs.response_log 原文（避免 contentDigest 截断影响解析）；
 * 输出 `{ parsed, aiModeRunId }`，落库仍由 service 完成。
 */
export const investmentEventNormalizeHandler: NodeHandler = async (_node, ctx) => {
  const prev = resolveInput(ctx);

  const aiModeRunIdRaw = Number(prev.aiModeRunId);
  const aiModeRunId = Number.isFinite(aiModeRunIdRaw) && aiModeRunIdRaw > 0 ? aiModeRunIdRaw : null;

  let responseLog = '';
  if (aiModeRunId) {
    const db = getDb();
    const [run] = await db
      .select({ responseLog: aiModeRuns.responseLog })
      .from(aiModeRuns)
      .where(eq(aiModeRuns.id, aiModeRunId))
      .limit(1);
    responseLog = String(run?.responseLog ?? '');
  }
  // 没有 run 记录时退化为节点留存的摘要（截断），只用于兜底，不影响正常路径
  if (!responseLog && typeof prev.contentDigest === 'string') {
    responseLog = prev.contentDigest;
  }

  const parsed: InvestmentEventAiParsed = await parseAndEnrichInvestmentEventResult({
    parseResult: prev.data ?? null,
    responseLog,
  });

  return { output: { parsed, aiModeRunId } };
};
