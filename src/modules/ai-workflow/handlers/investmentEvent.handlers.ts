import { eq } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { aiModeRuns } from '../../../db/schema.js';
import {
  normalizeInvestmentEventResultV2,
  type EventEvidencePack,
} from '../../data-analysis/providers/business/investmentEventNormalize.js';
import { investmentEventSectorService } from '../../../services/investmentEventSector.service.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeHandler,
} from '../types.js';

/**
 * 投资关注事件解读工作流节点（v2：核验 + 历史案例 + 结构化板块影响 + 版本化写库）
 *
 * - 提示词由 service 预先拼好（含证据包），buildContext 只透传；
 * - normalize 节点读取 run 入参 evidencePack 与 llm 输出，完成 v2 Schema/引用校验与板块标准化；
 * - 版本落库由后续写节点 write.investmentEvent.analysis 完成，本节点不写业务表。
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

/** 上下文构建：把 service 预先拼好的提示词原样交给 llm 节点（不取数、不写库） */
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

/** 空证据包兜底（正常路径由 service 传入完整证据包） */
function normalizeEvidencePack(raw: unknown): EventEvidencePack {
  if (isPlainObject(raw)) {
    return {
      fetchedAt: String(raw.fetchedAt || new Date().toISOString()),
      factEvidence: Array.isArray(raw.factEvidence) ? raw.factEvidence : [],
      historyCandidates: Array.isArray(raw.historyCandidates) ? raw.historyCandidates : [],
      searchErrors: Array.isArray(raw.searchErrors) ? raw.searchErrors : [],
      queries: Array.isArray(raw.queries) ? raw.queries : [],
    };
  }
  return {
    fetchedAt: new Date().toISOString(),
    factEvidence: [],
    historyCandidates: [],
    searchErrors: [{ queryType: 'FACT', code: 'EVIDENCE_PACK_MISSING' }],
    queries: [],
  };
}

/**
 * 结果归一化：读取 run 入参 evidencePack/eventMeta，校验模型 JSON 与证据引用，
 * 输出 { analysis, meta, partial, aiModeRunId } 交给写节点落库。
 */
export const investmentEventNormalizeHandler: NodeHandler = async (_node, ctx) => {
  const prev = resolveInput(ctx);
  const runInput = isPlainObject(ctx.input) ? ctx.input : {};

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
  if (!responseLog && typeof prev.contentDigest === 'string') {
    responseLog = prev.contentDigest;
  }

  const evidencePack = normalizeEvidencePack(runInput.evidencePack);
  const eventMeta = {
    eventId: Number(runInput.eventId ?? 0) || 0,
    revisionId: Number(runInput.revisionId ?? 0) || 0,
    triggerType: (String(runInput.triggerType || 'AI') === 'MANUAL_CORRECTION' ? 'MANUAL_CORRECTION' : 'AI') as 'AI' | 'MANUAL_CORRECTION',
    preserveManualPeriod: runInput.preserveManualPeriod !== false,
  };

  const normalized = await normalizeInvestmentEventResultV2({
    raw: prev.data ?? null,
    responseLog,
    evidencePack,
    eventMeta,
    resolveSectors: (items) => investmentEventSectorService.resolveSectors(ctx.userId, items),
  });

  if (!normalized.ok) {
    const errors = (normalized as { errors?: Array<{ path: string; message: string }> }).errors || [];
    const detail = errors.map((e) => `${e.path}: ${e.message}`).join('; ') || '未知校验错误';
    throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `事件分析结果校验失败: ${detail}`);
  }

  return {
    output: {
      analysis: normalized.analysis,
      partial: normalized.partial,
      aiModeRunId,
      meta: {
        ...eventMeta,
        preserveManualPeriod: runInput.preserveManualPeriod !== false,
        workflowRunId: ctx.runId,
      },
    },
  };
};
