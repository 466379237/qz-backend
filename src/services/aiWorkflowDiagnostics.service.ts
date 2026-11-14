import {
  assertWorkflowHandlers,
  loadEngineConfig,
  runSingleNodeForTest,
  runWorkflowWithDefinition,
} from '../modules/ai-workflow/engine.js';
import { normalizeDefinition } from '../modules/ai-workflow/definition.js';
import { resolveDefinitionLlmCallFactors } from '../modules/ai-workflow/llmCallFactor.js';
import { estimateExpectedLlmCalls } from '../modules/ai-workflow/preflight.js';
import { resolveEffectiveLimits } from '../modules/ai-workflow/runtime.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeMetrics,
  type WorkflowDefinition,
  type WorkflowRunOutcome,
} from '../modules/ai-workflow/types.js';
import { aiWorkflowAuthoringService } from './aiWorkflowAuthoring.service.js';
import { stockEvalService } from '../modules/data-analysis/providers/business/stockEval.provider.js';

/**
 * 编辑器诊断能力（U2）：
 *   1) 草稿试运行：validate_only 只校验不调模型、不落 run；live 真跑但业务写强制 propose；
 *   2) 节点单测：单节点用给定输入跑一次，区分不调模型 / 真调模型。
 *
 * 两者都不改变 run.error_code 数值口径；试运行 run 通过 run_scene='TRIAL' 区分。
 */

export interface DiagnosticsError {
  errorCode: string;
  code: number;
  message: string;
}

export interface TrialRunStats {
  nodeCount: number;
  edgeCount: number;
  llmNodeCount: number;
  writeNodeCount: number;
  batchNodeCount: number;
  estimatedLlmCalls: number | null;
  estimateParts: string[];
  conservative: boolean;
}

export interface TrialValidateResult {
  mode: 'validate_only';
  valid: boolean;
  workflowId: number;
  workflowKey: string;
  definitionSource: 'request' | 'draft';
  draftVersionId: number;
  stats: TrialRunStats | null;
  limits: {
    maxSteps: number;
    maxLlmCalls: number;
    maxCostYuan: number | null;
    maxBatchItems: number | null;
  } | null;
  warnings: string[];
  errors: DiagnosticsError[];
}

export interface TrialLiveResult {
  mode: 'live';
  trial: true;
  workflowId: number;
  workflowKey: string;
  definitionSource: 'request' | 'draft';
  draftVersionId: number;
  outcome: WorkflowRunOutcome;
  warnings: string[];
}

export interface TrialRunBody {
  mode?: 'validate_only' | 'live';
  definition?: unknown;
  input?: Record<string, any>;
  bizKey?: string | null;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toDiagnosticsError(error: WorkflowError): DiagnosticsError {
  return { errorCode: error.errorCode, code: error.code, message: error.message };
}

const EMPTY_TEST_METRICS: Required<NodeMetrics> = {
  llmCalls: 0,
  toolCalls: 0,
  promptTokens: 0,
  completionTokens: 0,
  costYuan: 0,
};

/** 试运行/单测的共性提示：让调用方提前知道哪些节点不会产生真实副作用 */
function collectWarnings(definition: WorkflowDefinition): string[] {
  const warnings: string[] = [];
  const writeNodes = definition.nodes.filter((node) => node.writeEffect === true);
  const approvalNodes = definition.nodes.filter((node) => node.nodeType === 'approval');
  if (writeNodes.length) {
    warnings.push(`试运行中 ${writeNodes.length} 个业务写节点只产 propose，不会写业务表（节点：${writeNodes.map((n) => n.nodeKey).join(', ')}）`);
  }
  if (approvalNodes.length) {
    warnings.push(`试运行遇到 approval 节点会挂起为 WAITING_APPROVAL（节点：${approvalNodes.map((n) => n.nodeKey).join(', ')}）；只想校验定义请用 validate_only`);
  }
  return warnings;
}

/**
 * 试运行的 K 兜底。
 *
 * stock_eval_v1 的 evaluate 节点在 llm.handler 内按 sys_configs
 * （stock_ai_mode_id → stock_eval_ai_mode_id → 名称）解析模式，定义里没有任何模式线索，
 * 预检只能给保守上界 9（最大 8 角色 + 1）。这里复用同一个解析函数拿真实模式，
 * 让估算收敛到「角色数 + 1」（4 角色 → 5），避免把真实只要 5 次的链路误判为超配额。
 * 只用于试运行/诊断的预估，不参与运行时取数，也不改变线上链路。
 */
async function resolveChainFallbackModeId(workflowKey: string): Promise<number | null> {
  if (workflowKey !== 'stock_eval_v1') return null;
  try {
    const mode = await stockEvalService.resolveStockEvalAiMode({ requireEnabled: false });
    const id = Number(mode?.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

class AiWorkflowDiagnosticsService {
  /**
   * 草稿试运行。
   * definition 优先取请求体（编辑器未保存内容），否则取库里最新 DRAFT。
   */
  async trialRun(idOrKey: string, body: TrialRunBody, userId: number): Promise<TrialValidateResult | TrialLiveResult> {
    const mode: 'validate_only' | 'live' = body?.mode === 'live' ? 'live' : 'validate_only';
    const workflow = await aiWorkflowAuthoringService.resolveWorkflow(idOrKey);
    const draft = await aiWorkflowAuthoringService.getDraft(idOrKey);

    const hasRequestDefinition = body?.definition !== undefined && body?.definition !== null;
    if (!hasRequestDefinition && !draft.draft) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        `工作流 ${workflow.workflowKey} 没有草稿，且请求未提供 definition`,
      );
    }
    const definitionSource: 'request' | 'draft' = hasRequestDefinition ? 'request' : 'draft';
    const rawDefinition = hasRequestDefinition ? body.definition : draft.draft!.definition;
    const draftVersionId = draft.draft ? Number(draft.draft.id) : 0;
    const input = isPlainObject(body?.input) ? body!.input! : {};

    try {
      // 与 saveDraft / publish 同一套校验：类型规范化 + 配置白名单 + 图校验 + tool 登记
      const definition = await aiWorkflowAuthoringService.validateDefinition(rawDefinition);
      assertWorkflowHandlers(definition);
      const warnings = collectWarnings(definition);

      // 编辑器只回传 nodes/edges 时 limits 会缺失，直接退到全局默认（4），
      // 与线上生效值（stock_eval_v1 = 6）不一致；试运行用线上版本 limits 兜底并显式提示，
      // 避免「明明线上够用，试运行却被预检拒掉」。
      // normalizeDefinition 会把 limits 规范成含 undefined 字段的对象，这里只数「真正声明了数值」的键
      const declaredLimitKeys = definition.limits && typeof definition.limits === 'object'
        ? Object.values(definition.limits).filter((v) => typeof v === 'number' && Number.isFinite(v)).length
        : 0;
      if (!declaredLimitKeys && workflow.currentVersionId) {
        const published = await aiWorkflowAuthoringService.getVersionDefinition(workflow.currentVersionId);
        if (published?.limits && Object.keys(published.limits).length) {
          definition.limits = published.limits;
          warnings.push(
            `请求定义未声明 limits，已继承线上版本配额（maxLlmCalls=${published.limits.maxLlmCalls ?? '默认'}）`,
          );
        }
      }

      const config = await loadEngineConfig();
      const limits = resolveEffectiveLimits(definition, config);
      const factors = await resolveDefinitionLlmCallFactors(definition, input, {
        fallbackModeId: await resolveChainFallbackModeId(workflow.workflowKey),
      });
      // 展示口径按「真实模型调用次数」估算（含多角色系数 K），便于评估成本；
      // 预检比较用的是节点尝试次数（B0-1 后与运行时闸门同口径），两者不混用。
      const estimate = estimateExpectedLlmCalls(definition, input, limits.batchMaxItems, factors, 'call');

      if (mode === 'validate_only') {
        return {
          mode,
          valid: true,
          workflowId: workflow.id,
          workflowKey: workflow.workflowKey,
          definitionSource,
          draftVersionId,
          stats: {
            nodeCount: definition.nodes.length,
            edgeCount: definition.edges.length,
            llmNodeCount: definition.nodes.filter((node) => node.nodeType === 'llm').length,
            writeNodeCount: definition.nodes.filter((node) => node.writeEffect === true).length,
            batchNodeCount: definition.nodes.filter((node) => node.nodeType === 'batch').length,
            estimatedLlmCalls: estimate.value,
            estimateParts: estimate.parts,
            conservative: Boolean(estimate.conservative),
          },
          limits: {
            maxSteps: limits.maxSteps,
            maxLlmCalls: limits.maxLlmCalls,
            maxCostYuan: limits.maxCostYuan,
            maxBatchItems: limits.batchMaxItems,
          },
          warnings,
          errors: [],
        };
      }

      // live：真调模型，但业务写始终投影子，绝不写业务表
      const outcome = await runWorkflowWithDefinition({
        workflowId: workflow.id,
        workflowKey: workflow.workflowKey,
        versionId: draftVersionId,
        definition,
        userId,
        input,
        bizKey: body?.bizKey ?? null,
        shadowMode: true,
        // 与 validate_only 用同一份收敛后的估算，替代引擎的静态保守上界（否则 9 > 6 必被拒）
        expectedLlmCalls: estimate.value,
      });
      return {
        mode,
        trial: true,
        workflowId: workflow.id,
        workflowKey: workflow.workflowKey,
        definitionSource,
        draftVersionId,
        outcome,
        warnings,
      };
    } catch (error: any) {
      // validate_only 把校验失败作为业务结果返回（前端一次拿到全部失败项），不抛 HTTP 错误
      if (mode === 'validate_only' && error instanceof WorkflowError) {
        return {
          mode,
          valid: false,
          workflowId: workflow.id,
          workflowKey: workflow.workflowKey,
          definitionSource,
          draftVersionId,
          stats: null,
          limits: null,
          warnings: [],
          errors: [toDiagnosticsError(error)],
        };
      }
      throw error;
    }
  }

  /**
   * 节点单测。
   * node 直接取编辑器里的节点对象；edges 仅用于 branch 选边（目标节点自动补 stub）。
   */
  async testNode(body: any, userId: number): Promise<any> {
    const mode: 'validate_only' | 'live' = body?.mode === 'live' ? 'live' : 'validate_only';
    const rawNode = body?.node;
    if (!isPlainObject(rawNode)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, 'node 必填（传编辑器里的节点对象）');
    }
    const nodeKey = String(rawNode.nodeKey ?? '').trim();
    if (!nodeKey) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, 'node.nodeKey 不能为空');
    }

    try {
      const rawEdges: any[] = Array.isArray(body?.edges) ? body.edges : [];
      // branch 选边要求目标节点存在：把边目标补成 end stub，避免单测因为「图不完整」被拒
      const seen = new Set<string>([nodeKey]);
      const stubNodes: any[] = [];
      for (const edge of rawEdges) {
        const to = String(edge?.to ?? '').trim();
        if (to && !seen.has(to)) {
          seen.add(to);
          stubNodes.push({ nodeKey: to, nodeType: 'end' });
        }
      }
      const definition = normalizeDefinition({ nodes: [rawNode, ...stubNodes], edges: rawEdges });
      const node = definition.nodes.find((item) => item.nodeKey === nodeKey)!;

      const result = await runSingleNodeForTest({
        mode,
        node,
        edges: definition.edges,
        input: isPlainObject(body?.input) ? body.input : {},
        vars: isPlainObject(body?.vars) ? body.vars : {},
        prevOutput: body?.prevOutput ?? null,
        iteration: isPlainObject(body?.iteration) ? body.iteration : {},
        userId,
        workflowKey: body?.workflowKey ? String(body.workflowKey) : undefined,
      });
      return { valid: true, errors: [], ...result };
    } catch (error: any) {
      if (mode === 'validate_only' && error instanceof WorkflowError) {
        return {
          valid: false,
          mode,
          executed: false,
          llmSkipped: false,
          output: null,
          metrics: { ...EMPTY_TEST_METRICS },
          durationMs: 0,
          resolvedInputs: {},
          warnings: [],
          errors: [toDiagnosticsError(error)],
        };
      }
      throw error;
    }
  }
}

export const aiWorkflowDiagnosticsService = new AiWorkflowDiagnosticsService();
