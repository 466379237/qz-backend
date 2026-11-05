import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { aiWorkflows, aiWorkflowVersions } from '../../db/schema.js';
import { sysConfigService } from '../../services/sysConfig.service.js';
import { aiWorkflowRunService } from '../../services/aiWorkflowRun.service.js';
import { logger } from '../../utils/logger.js';
import { executeTool } from './handlers/tool.handler.js';
import { getRuleHandler, RULE_HANDLERS, RULE_HANDLER_CONFIG_KEYS } from './handlers/rule.handlers.js';
import { executeLlmNode } from './handlers/llm.handler.js';
import { executeValidateNode } from './handlers/validate.handler.js';
import { getRunController, registerRun, unregisterRun } from './runRegistry.js';
import {
  ENGINE_ERRORS,
  WORKFLOW_NODE_TYPES,
  WorkflowError,
  type EngineConfig,
  type NodeContext,
  type NodeExecutionResult,
  type NodeMetrics,
  type RunStatus,
  type WorkflowDefinition,
  type WorkflowNodeDef,
  type WorkflowRunOutcome,
} from './types.js';

/**
 * 顺序执行器（拆解 T11~T16）
 *
 * 执行语义（P0 边界，不支持并行 / 分支 / 子流程）：
 *   1) 从 start 节点起（缺失则取入度为 0 的第一个节点），沿单出边一路走；
 *   2) 每个节点执行前检查 max_steps，命中 end 或没有出边即结束；
 *   3) 节点重试按 attempt 逐条落 trace，attempt_no 递增，run 以最后一次结果判定；
 *   4) 节点超时取 min(节点 timeout_ms, ai_workflow_node_timeout_ms)，默认 60000；
 *   5) 未知 node_type / 未注册 handler 直接失败，不静默跳过。
 */

/** sys_configs 的兜底默认值（与 165 迁移 seed 一致） */
const ENGINE_DEFAULTS: EngineConfig = {
  enabled: false,
  rolloutUserIds: '',
  stockEvalV1Enabled: false,
  nodeTimeoutMs: 60000,
  nodeMaxRetry: 1,
  maxSteps: 20,
  maxLlmCalls: 4,
  fallbackPolicy: 'legacy_on_error',
};

/** 大字段落 trace 前截断，避免超大对象撑爆 MEDIUMTEXT */
const TRACE_JSON_LIMIT = 20000;
const TRACE_SUMMARY_LIMIT = 500;

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  logger.warn(`[ai-workflow] 配置布尔值非法，按默认值 ${fallback} 处理: ${raw}`);
  return fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number, label: string): number {
  const text = String(raw ?? '').trim();
  if (!text) return fallback;
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) {
    logger.warn(`[ai-workflow] 配置 ${label} 非法（${raw}），按默认值 ${fallback} 处理`);
    return fallback;
  }
  return Math.floor(parsed);
}

/**
 * 批量读取 8 个 ai_workflow_* 配置（每次执行前读，不做进程内缓存，保证开关即时生效）
 */
export async function loadEngineConfig(): Promise<EngineConfig> {
  const rows = await sysConfigService.getList('ai_workflow');
  const map = new Map<string, string>();
  for (const row of rows as any[]) {
    if (row.deletedAt) continue;
    map.set(String(row.configKey), String(row.configValue ?? ''));
  }

  const policyRaw = String(map.get('ai_workflow_fallback_policy') ?? '').trim();
  let fallbackPolicy: EngineConfig['fallbackPolicy'] = ENGINE_DEFAULTS.fallbackPolicy;
  if (policyRaw === 'legacy_on_error' || policyRaw === 'fail_fast') {
    fallbackPolicy = policyRaw;
  } else if (policyRaw) {
    logger.warn(`[ai-workflow] 回落策略非法（${policyRaw}），按 legacy_on_error 处理`);
  }

  return {
    enabled: parseBool(map.get('ai_workflow_enabled'), ENGINE_DEFAULTS.enabled),
    rolloutUserIds: String(map.get('ai_workflow_rollout_user_ids') ?? '').trim(),
    stockEvalV1Enabled: parseBool(map.get('ai_workflow_stock_eval_v1_enabled'), ENGINE_DEFAULTS.stockEvalV1Enabled),
    nodeTimeoutMs: parsePositiveInt(map.get('ai_workflow_node_timeout_ms'), ENGINE_DEFAULTS.nodeTimeoutMs, 'node_timeout_ms'),
    nodeMaxRetry: parsePositiveInt(map.get('ai_workflow_node_max_retry'), ENGINE_DEFAULTS.nodeMaxRetry, 'node_max_retry'),
    maxSteps: parsePositiveInt(map.get('ai_workflow_max_steps'), ENGINE_DEFAULTS.maxSteps, 'max_steps') || ENGINE_DEFAULTS.maxSteps,
    maxLlmCalls: parsePositiveInt(map.get('ai_workflow_max_llm_calls'), ENGINE_DEFAULTS.maxLlmCalls, 'max_llm_calls') || ENGINE_DEFAULTS.maxLlmCalls,
    fallbackPolicy,
  };
}

function truncate(text: string, limit: number, marker = '...[TRUNCATED]'): string {
  if (!text) return '';
  if (text.length <= limit) return text;
  return text.slice(0, Math.max(0, limit - marker.length)) + marker;
}

function safeJson(value: unknown, limit = TRACE_JSON_LIMIT): string {
  try {
    return truncate(JSON.stringify(value) ?? '', limit);
  } catch {
    return '[UNSERIALIZABLE]';
  }
}

function normalizeError(error: any): WorkflowError {
  if (error instanceof WorkflowError) return error;
  const code = Number(error?.code);
  if (Number.isFinite(code) && code > 0) {
    return new WorkflowError(code, String(error?.errorCode || 'NODE_FAILED'), String(error?.message || '节点执行失败'));
  }
  return new WorkflowError(ENGINE_ERRORS.INTERNAL.code, ENGINE_ERRORS.INTERNAL.errorCode, String(error?.message || '节点执行异常'));
}

/**
 * 配置里禁止出现的「实现类」字段：规则/校验节点只能声明参数，不能写表达式/脚本/模板。
 * 这是 P0 的安全底线（配置只能选 handler_key），定义期即拒绝，不产生 run。
 */
const FORBIDDEN_NODE_CONFIG_KEYS = [
  'expression', 'expr', 'code', 'script', 'eval', 'template', 'snippet', 'function', 'fn', 'body', 'python', 'sql',
];

/** 各节点类型允许的 config 顶层键（rule 走 handler 维度白名单，见 RULE_HANDLER_CONFIG_KEYS） */
const NODE_CONFIG_KEYS: Record<string, readonly string[]> = {
  start: [],
  end: [],
  llm: ['modeId', 'modelId', 'temperature', 'maxTokens', 'systemPrompt', 'input'],
  tool: ['params'],
  validate: ['requiredKeys', 'enums', 'expectArrayKey'],
};

function assertNodeConfigAllowed(node: WorkflowNodeDef): void {
  const config = node.config;
  if (config === undefined || config === null) return;
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `节点 ${node.nodeKey} 的 config 必须是对象`);
  }
  for (const key of Object.keys(config as Record<string, unknown>)) {
    if (FORBIDDEN_NODE_CONFIG_KEYS.includes(key.toLowerCase())) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        `节点 ${node.nodeKey} 的 config 含禁用字段 "${key}"：配置只能选 handler_key + 白名单参数，不能写表达式/脚本/模板实现`,
      );
    }
    if (node.nodeType === 'rule') {
      const allowed = RULE_HANDLER_CONFIG_KEYS[String(node.handlerKey ?? '').trim()];
      if (allowed && !allowed.includes(key)) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          `节点 ${node.nodeKey} 的 config 字段 "${key}" 未在 handler ${node.handlerKey} 的白名单内（允许: ${allowed.join(', ') || '无'}）`,
        );
      }
      continue;
    }
    const allowed = NODE_CONFIG_KEYS[node.nodeType];
    if (allowed && !allowed.includes(key)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        `节点 ${node.nodeKey}（${node.nodeType}）的 config 字段 "${key}" 不在白名单内（允许: ${allowed.join(', ') || '无'}）`,
      );
    }
  }
}

/** 校验并规范化 definition：类型闭集、node_key 唯一、edges 指向已存在节点、config 键白名单 */
function normalizeDefinition(raw: unknown): WorkflowDefinition {
  const source = (raw ?? {}) as any;
  const nodes: WorkflowNodeDef[] = Array.isArray(source.nodes) ? source.nodes : [];
  const edges: Array<{ from: string; to: string }> = Array.isArray(source.edges)
    ? source.edges.map((edge: any) => ({ from: String(edge?.from ?? ''), to: String(edge?.to ?? '') }))
    : [];
  if (!nodes.length) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '工作流定义缺少 nodes');
  }

  const seen = new Set<string>();
  const normalizedNodes = nodes.map((node) => {
    const nodeKey = String(node.nodeKey ?? '').trim();
    if (!nodeKey) throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '存在 nodeKey 为空的节点');
    if (seen.has(nodeKey)) throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `nodeKey 重复: ${nodeKey}`);
    seen.add(nodeKey);

    const nodeType = String(node.nodeType ?? '').trim();
    if (!(WORKFLOW_NODE_TYPES as readonly string[]).includes(nodeType)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.UNKNOWN_NODE_TYPE,
        `未知节点类型 ${nodeType}（node=${nodeKey}）；P0 仅支持 ${WORKFLOW_NODE_TYPES.join(' / ')}`,
      );
    }
    const normalizedNode = { ...node, nodeKey, nodeType };
    // 定义期拒绝「配置写实现」：非法 config 键不产生 run
    assertNodeConfigAllowed(normalizedNode);
    return normalizedNode;
  });

  for (const edge of edges) {
    if (!seen.has(edge.from) || !seen.has(edge.to)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `edges 指向不存在的节点: ${edge.from} → ${edge.to}`);
    }
  }
  return { nodes: normalizedNodes, edges };
}

/** 单出边：取第一条出边的目标；走到多出边说明不是 P0 定义 */
function nextNodeKey(node: WorkflowNodeDef, nextMap: Map<string, string>): string | null {
  return nextMap.get(node.nodeKey) ?? (node.nextNodeKey ? String(node.nextNodeKey) : null);
}

interface LoadedWorkflow {
  workflowId: number;
  workflowKey: string;
  versionId: number;
  definition: WorkflowDefinition;
}

async function loadWorkflowByKey(workflowKey: string, versionId?: number): Promise<LoadedWorkflow> {
  const db = getDb();
  const [workflow] = await db
    .select()
    .from(aiWorkflows)
    .where(and(eq(aiWorkflows.workflowKey, String(workflowKey ?? '').trim()), isNull(aiWorkflows.deletedAt)))
    .limit(1);
  if (!workflow) {
    throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `工作流不存在: ${workflowKey}`);
  }
  const effectiveVersionId = Number(versionId ?? workflow.currentVersionId);
  if (!effectiveVersionId) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `工作流未设置当前版本（未发布）: ${workflowKey}`);
  }
  return loadWorkflowByIds(Number(workflow.id), effectiveVersionId, workflow.workflowKey);
}

async function loadWorkflowByIds(workflowId: number, versionId: number, workflowKey?: string): Promise<LoadedWorkflow> {
  const db = getDb();
  const [workflow] = await db
    .select()
    .from(aiWorkflows)
    .where(and(eq(aiWorkflows.id, workflowId), isNull(aiWorkflows.deletedAt)))
    .limit(1);
  if (!workflow) {
    throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `工作流不存在: id=${workflowId}`);
  }
  const [version] = await db
    .select()
    .from(aiWorkflowVersions)
    .where(and(eq(aiWorkflowVersions.id, versionId), isNull(aiWorkflowVersions.deletedAt)))
    .limit(1);
  if (!version) {
    throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `工作流版本不存在: id=${versionId}`);
  }
  return {
    workflowId: Number(workflow.id),
    workflowKey: workflowKey || workflow.workflowKey,
    versionId: Number(version.id),
    definition: normalizeDefinition(version.definition),
  };
}

/** 派发单个节点：未知类型/未注册 handler 一律 2001，不静默跳过 */
async function dispatchNode(node: WorkflowNodeDef, ctx: NodeContext): Promise<NodeExecutionResult> {
  switch (node.nodeType) {
    case 'start':
    case 'end':
      return { output: ctx.prevOutput !== undefined ? ctx.prevOutput : null };
    case 'llm':
      return executeLlmNode(node, ctx);
    case 'validate':
      return executeValidateNode(node, ctx);
    case 'rule': {
      const handler = getRuleHandler(String(node.handlerKey ?? ''));
      if (!handler) {
        throw WorkflowError.from(ENGINE_ERRORS.MISSING_HANDLER, `rule handler 未注册: ${node.handlerKey}`);
      }
      return handler(node, ctx);
    }
    case 'tool': {
      const toolKey = String(node.handlerKey ?? '').trim();
      if (!toolKey) {
        throw WorkflowError.from(ENGINE_ERRORS.MISSING_HANDLER, `tool 节点缺少 handler_key（tool_key）: ${node.nodeKey}`);
      }
      const config = (node.config || {}) as Record<string, any>;
      const params = (config.params && typeof config.params === 'object') ? config.params : {};
      // audit=false：由引擎统一写一条 step trace，避免同一节点出现两行
      const output = await executeTool({
        toolKey,
        params,
        userId: ctx.userId,
        runId: ctx.runId,
        nodeKey: node.nodeKey,
        seq: 1,
        audit: false,
      });
      return { output, metrics: { toolCalls: 1 } };
    }
    default:
      throw WorkflowError.from(ENGINE_ERRORS.UNKNOWN_NODE_TYPE, `未知节点类型: ${node.nodeType}`);
  }
}

interface Counters extends Required<NodeMetrics> {
  totalSteps: number;
  durationMs: number;
  /** 已发起的 LLM 调用次数（含未成功的尝试），用于 max_llm_calls 拦截 */
  llmAttempts: number;
}

interface ExecuteCoreParams {
  loaded: LoadedWorkflow;
  runId: number;
  runNo: string;
  userId: number;
  bizKey?: string | null;
  input: Record<string, any>;
  config: EngineConfig;
  /** resume 时已成功节点的输出（空对象表示全新执行） */
  resumeOutputs: Record<string, any>;
  isResume: boolean;
}

/**
 * 主循环：单出边顺序执行 + 超时重试 + 步数/LLM 上限 + 取消 + resume 跳过已成功节点
 */
async function executeCore(params: ExecuteCoreParams): Promise<WorkflowRunOutcome> {
  const { loaded, runId, runNo, userId, bizKey, input, config, resumeOutputs, isResume } = params;
  const { definition, workflowId, workflowKey, versionId } = loaded;
  const nodeMap = new Map<string, WorkflowNodeDef>();
  const nextMap = new Map<string, string>();
  const incoming = new Set<string>();
  for (const node of definition.nodes) nodeMap.set(node.nodeKey, node);
  for (const edge of definition.edges) {
    if (!nextMap.has(edge.from)) nextMap.set(edge.from, edge.to);
    incoming.add(edge.to);
  }

  const startNode = definition.nodes.find((node) => node.nodeType === 'start')
    || definition.nodes.find((node) => !incoming.has(node.nodeKey));
  if (!startNode) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '工作流没有 start 节点，也找不到入度为 0 的起点');
  }

  const controller = registerRun(runId);
  // resume 时把已执行步数带进计数器：既保证 seq 连续，也让步数上限对跨进程续跑同样有效
  const priorSteps = isResume ? await countExecutedSteps(runId) : 0;
  const counters: Counters = {
    totalSteps: priorSteps,
    llmCalls: 0,
    toolCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    costYuan: 0,
    durationMs: 0,
    llmAttempts: 0,
  };
  const runStartedAt = Date.now();
  let currentNodeKey: string | null = startNode.nodeKey;
  let prevOutput: any = undefined;
  let finalOutput: any = null;
  let cycleDetected = false;
  const visited = new Set<string>();
  let stepCursor = priorSteps;

  try {
    await aiWorkflowRunService.markRunning(runId, currentNodeKey);

    let cursor: string | null = startNode.nodeKey;
    while (cursor) {
      if (controller.signal.aborted) {
        throw WorkflowError.from(ENGINE_ERRORS.CANCELLED, '执行已取消');
      }
      const node = nodeMap.get(cursor);
      if (!node) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `边指向不存在的节点: ${cursor}`);
      }
      currentNodeKey = node.nodeKey;

      // resume：已 SUCCESS 的节点直接从 output_json 恢复，不重跑、不新增 trace
      if (isResume && Object.prototype.hasOwnProperty.call(resumeOutputs, node.nodeKey)) {
        prevOutput = resumeOutputs[node.nodeKey];
        cursor = node.nodeType === 'end' ? null : nextNodeKey(node, nextMap);
        continue;
      }

      if (visited.has(node.nodeKey)) cycleDetected = true;
      if (counters.totalSteps >= config.maxSteps) {
        throw WorkflowError.from(
          ENGINE_ERRORS.MAX_STEPS,
          `超过最大步数 ai_workflow_max_steps=${config.maxSteps}（第 ${counters.totalSteps + 1} 步被截断${cycleDetected ? '，疑似 edges 成环' : ''}）`,
        );
      }

      try {
        // 步数在进入节点时即计数（重试不重复计步，失败的节点也算一步）
        counters.totalSteps += 1;
        const stepSeq = stepCursor + 1;
        stepCursor += 1;
        const result = await executeNodeWithRetry(node, {
          runId,
          workflowId,
          versionId,
          workflowKey,
          userId,
          bizKey,
          input,
          prevOutput,
          outputs: resumeOutputs,
          attemptsSignal: controller.signal,
          config,
          counters,
          stepSeq,
        });
        visited.add(node.nodeKey);
        applyMetrics(counters, result.metrics);

        const output = result.output !== undefined ? result.output : prevOutput;
        prevOutput = output;
        currentOutputs(resumeOutputs, node.nodeKey, output);

        await aiWorkflowRunService.updateProgress(runId, snapshotProgress(counters, node.nodeKey));

        if (node.nodeType === 'end') {
          finalOutput = output;
          currentNodeKey = null;
          cursor = null;
        } else {
          cursor = nextNodeKey(node, nextMap);
          currentNodeKey = cursor;
        }
      } catch (error) {
        const workflowError = normalizeError(error);
        if (workflowError.errorCode === ENGINE_ERRORS.CANCELLED.errorCode && controller.signal.aborted) {
          throw workflowError;
        }
        throw Object.assign(workflowError, { failedNodeKey: node.nodeKey });
      }
    }

    // 没有 end 节点时按「隐式结束」处理（单出边走完即成功）
    const successOutcome = await finishOutcome({
      runId, runNo, loaded, counters, runStartedAt, status: 'SUCCESS',
      currentNodeKey: null, output: finalOutput, error: null, config, cycleDetected,
    });
    return successOutcome;
  } catch (error: any) {
    const workflowError = normalizeError(error);
    // 注意：2001 是多语义业务码，取消必须按 errorCode 字符串判定，不能只看数字码
    const isCancelled = controller.signal.aborted
      || workflowError.errorCode === ENGINE_ERRORS.CANCELLED.errorCode;
    const status: RunStatus = isCancelled ? 'CANCELLED' : 'FAILED';
    const failedNodeKey = error?.failedNodeKey ?? currentNodeKey ?? null;
    const outcome = await finishOutcome({
      runId, runNo, loaded, counters, runStartedAt, status,
      currentNodeKey: failedNodeKey,
      output: null,
      error: workflowError,
      config,
      cycleDetected,
    });
    return outcome;
  } finally {
    unregisterRun(runId);
  }
}

function currentOutputs(outputs: Record<string, any>, nodeKey: string, output: any): void {
  outputs[nodeKey] = output;
}

function applyMetrics(counters: Counters, metrics?: NodeMetrics): void {
  if (!metrics) return;
  counters.llmCalls += Number(metrics.llmCalls ?? 0);
  counters.toolCalls += Number(metrics.toolCalls ?? 0);
  counters.promptTokens += Number(metrics.promptTokens ?? 0);
  counters.completionTokens += Number(metrics.completionTokens ?? 0);
  counters.costYuan += Number(metrics.costYuan ?? 0);
}

function snapshotProgress(counters: Counters, currentNodeKey: string | null) {
  return {
    currentNodeKey,
    totalSteps: counters.totalSteps,
    llmCalls: counters.llmCalls,
    toolCalls: counters.toolCalls,
    promptTokens: counters.promptTokens,
    completionTokens: counters.completionTokens,
    costYuan: counters.costYuan,
  };
}

/** resume 时已执行的节点数（trace 条数按 seq 去重，attempt 不重复计数） */
async function countExecutedSteps(runId: number): Promise<number> {
  const steps = await aiWorkflowRunService.getRunStepsLean(runId);
  const seqs = new Set<number>();
  for (const step of steps) seqs.add(Number(step.seq));
  return seqs.size;
}

interface NodeAttemptParams {
  runId: number;
  workflowId: number;
  versionId: number;
  workflowKey: string;
  userId: number;
  bizKey?: string | null;
  input: Record<string, any>;
  prevOutput: any;
  outputs: Record<string, any>;
  attemptsSignal: AbortSignal;
  config: EngineConfig;
  counters: Counters;
  stepSeq: number;
}

/**
 * 单节点执行 + 超时 + 重试
 * 每次尝试都写一条 trace（attempt_no 递增），run 以最后一次结果判定。
 */
async function executeNodeWithRetry(node: WorkflowNodeDef, params: NodeAttemptParams): Promise<NodeExecutionResult> {
  const maxRetry = node.maxRetry !== null && node.maxRetry !== undefined
    ? Math.max(0, Math.floor(Number(node.maxRetry)))
    : params.config.nodeMaxRetry;
  const nodeTimeout = node.timeoutMs !== null && node.timeoutMs !== undefined
    ? Math.max(1, Math.floor(Number(node.timeoutMs)))
    : params.config.nodeTimeoutMs;
  // 节点只能收紧、不能突破全局上限
  const timeoutMs = Math.min(nodeTimeout, params.config.nodeTimeoutMs);
  const attempts = 1 + maxRetry;
  let lastError: WorkflowError | null = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // LLM 配额在调用前拦截：超限即终止，不产生真实费用（仍落一条 FAILED trace，保证节点 trace 完整）
    if (node.nodeType === 'llm') {
      if (params.counters.llmAttempts >= params.config.maxLlmCalls) {
        lastError = WorkflowError.from(
          ENGINE_ERRORS.MAX_LLM_CALLS,
          `超过 LLM 调用上限 ai_workflow_max_llm_calls=${params.config.maxLlmCalls}（节点 ${node.nodeKey}）`,
        );
        const blockedAt = new Date();
        await aiWorkflowRunService.createStepRun({
          runId: params.runId,
          nodeKey: node.nodeKey,
          nodeType: node.nodeType,
          handlerKey: node.handlerKey ?? null,
          seq: params.stepSeq,
          status: 'FAILED',
          attemptNo: attempt,
          inputSummary: truncate(`${node.nodeType}:${node.nodeKey} 命中 LLM 调用上限`, TRACE_SUMMARY_LIMIT),
          outputSummary: truncate(`[${lastError.code}] ${lastError.errorCode}`, TRACE_SUMMARY_LIMIT),
          inputJson: safeJson({ nodeKey: node.nodeKey, attemptNo: attempt, quota: params.config.maxLlmCalls }),
          outputJson: null,
          errorMessage: truncate(`[${lastError.code}] ${lastError.errorCode}: ${lastError.message}`, 2000),
          durationMs: 0,
          startedAt: blockedAt,
          finishedAt: blockedAt,
        });
        break;
      }
      params.counters.llmAttempts += 1;
    }

    const startedAt = new Date();
    const startMs = Date.now();
    const attemptController = new AbortController();
    const onRunAbort = () => attemptController.abort();
    if (params.attemptsSignal.aborted) attemptController.abort();
    else params.attemptsSignal.addEventListener('abort', onRunAbort, { once: true });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      attemptController.abort();
    }, timeoutMs);
    const cancelError = () => WorkflowError.from(ENGINE_ERRORS.CANCELLED, '执行已取消');
    const timeoutError = () => WorkflowError.from(ENGINE_ERRORS.NODE_TIMEOUT, `节点超时（${timeoutMs}ms）: ${node.nodeKey}`);
    const abortRejection = new Promise<never>((_, reject) => {
      if (attemptController.signal.aborted) {
        // 进入节点前就被取消/已超时（timeout 最小 1ms），直接以对应错误结束本次尝试
        reject(params.attemptsSignal.aborted ? cancelError() : timeoutError());
        return;
      }
      attemptController.signal.addEventListener('abort', () => {
        reject(params.attemptsSignal.aborted ? cancelError() : timeoutError());
      }, { once: true });
    });

    const ctx: NodeContext = {
      runId: params.runId,
      workflowId: params.workflowId,
      versionId: params.versionId,
      workflowKey: params.workflowKey,
      userId: params.userId,
      bizKey: params.bizKey ?? null,
      input: params.input,
      prevOutput: params.prevOutput,
      outputs: params.outputs,
      attemptNo: attempt,
      signal: attemptController.signal,
    };
    const inputTrace = {
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      handlerKey: node.handlerKey ?? null,
      attemptNo: attempt,
      input: params.input,
      prevOutput: params.prevOutput,
      config: node.config ?? null,
    };

    try {
      const result = await Promise.race([dispatchNode(node, ctx), abortRejection]);
      const durationMs = Date.now() - startMs;
      // 业务阻断（如占位净化后仍不放行）：trace 记 FAILED 但保留处理后的 output_json，且不重试
      if (result?.block) {
        const blockError = new WorkflowError(
          result.block.code ?? ENGINE_ERRORS.NODE_FAILED.code,
          result.block.errorCode,
          result.block.message,
        );
        lastError = blockError;
        await aiWorkflowRunService.createStepRun({
          runId: params.runId,
          nodeKey: node.nodeKey,
          nodeType: node.nodeType,
          handlerKey: node.handlerKey ?? null,
          seq: params.stepSeq,
          status: 'FAILED',
          attemptNo: attempt,
          inputSummary: truncate(`${node.nodeType}:${node.nodeKey} ${safeJson(inputTrace)}`, TRACE_SUMMARY_LIMIT),
          outputSummary: truncate(result.block.message, TRACE_SUMMARY_LIMIT),
          inputJson: safeJson(inputTrace),
          outputJson: safeJson(result.output),
          errorMessage: truncate(`[${blockError.code}] ${blockError.errorCode}: ${blockError.message}`, 2000),
          durationMs,
          startedAt,
          finishedAt: new Date(),
        });
        break;
      }
      await aiWorkflowRunService.createStepRun({
        runId: params.runId,
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        handlerKey: node.handlerKey ?? null,
        seq: params.stepSeq,
        status: 'SUCCESS',
        attemptNo: attempt,
        inputSummary: truncate(`${node.nodeType}:${node.nodeKey} ${safeJson(inputTrace)}`, TRACE_SUMMARY_LIMIT),
        outputSummary: truncate(safeJson(result?.output), TRACE_SUMMARY_LIMIT),
        inputJson: safeJson(inputTrace),
        outputJson: safeJson(result?.output),
        durationMs,
        startedAt,
        finishedAt: new Date(),
      });
      return result;
    } catch (error: any) {
      const durationMs = Date.now() - startMs;
      const workflowError = timedOut
        ? WorkflowError.from(ENGINE_ERRORS.NODE_TIMEOUT, `节点超时（${timeoutMs}ms）: ${node.nodeKey}`)
        : normalizeError(error);
      lastError = workflowError;
      await aiWorkflowRunService.createStepRun({
        runId: params.runId,
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        handlerKey: node.handlerKey ?? null,
        seq: params.stepSeq,
        status: 'FAILED',
        attemptNo: attempt,
        inputSummary: truncate(`${node.nodeType}:${node.nodeKey} ${safeJson(inputTrace)}`, TRACE_SUMMARY_LIMIT),
        outputSummary: truncate(`[${workflowError.code}] ${workflowError.errorCode}`, TRACE_SUMMARY_LIMIT),
        inputJson: safeJson(inputTrace),
        outputJson: null,
        errorMessage: truncate(`[${workflowError.code}] ${workflowError.errorCode}: ${workflowError.message}`, 2000),
        durationMs,
        startedAt,
        finishedAt: new Date(),
      });

      if (params.attemptsSignal.aborted) break;
      if (workflowError.errorCode === ENGINE_ERRORS.CANCELLED.errorCode) break;
      // 步数/LLM 上限、未知类型、handler 缺失：重试也没有意义，直接终止
      if (
        workflowError.errorCode === ENGINE_ERRORS.MAX_STEPS.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.MAX_LLM_CALLS.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.UNKNOWN_NODE_TYPE.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.MISSING_HANDLER.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.INVALID_DEFINITION.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.OUTPUT_CONTRACT_INVALID.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.PLACEHOLDER_REMAINS.errorCode
      ) {
        break;
      }
    } finally {
      clearTimeout(timer);
      params.attemptsSignal.removeEventListener('abort', onRunAbort);
    }
  }

  throw lastError ?? WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `节点执行失败: ${node.nodeKey}`);
}

interface FinishParams {
  runId: number;
  runNo: string;
  loaded: LoadedWorkflow;
  counters: Counters;
  runStartedAt: number;
  status: RunStatus;
  currentNodeKey: string | null;
  output: any;
  error: WorkflowError | null;
  config: EngineConfig;
  cycleDetected: boolean;
}

async function finishOutcome(params: FinishParams): Promise<WorkflowRunOutcome> {
  const durationMs = Date.now() - params.runStartedAt;
  const failed = params.status !== 'SUCCESS';
  const fallbackRequired = failed && params.config.fallbackPolicy === 'legacy_on_error';

  await aiWorkflowRunService.finishRun(params.runId, {
    status: params.status,
    currentNodeKey: params.currentNodeKey,
    totalSteps: params.counters.totalSteps,
    llmCalls: params.counters.llmCalls,
    toolCalls: params.counters.toolCalls,
    promptTokens: params.counters.promptTokens,
    completionTokens: params.counters.completionTokens,
    costYuan: params.counters.costYuan,
    durationMs,
    errorCode: params.error ? params.error.code : null,
    errorMessage: params.error ? `[${params.error.code}] ${params.error.errorCode}: ${params.error.message}` : null,
    // 真正回落旧路径由 B5 rollout 承担；引擎只负责标记「需要回落」，不虚报 fallback_used
    fallbackUsed: false,
  });

  if (params.error) {
    logger.warn(`[ai-workflow] run 结束: runNo=${params.runNo}, status=${params.status}, code=${params.error.code}, msg=${params.error.message}`);
  } else {
    logger.info(`[ai-workflow] run 结束: runNo=${params.runNo}, status=${params.status}, steps=${params.counters.totalSteps}`);
  }

  return {
    runId: params.runId,
    runNo: params.runNo,
    workflowId: params.loaded.workflowId,
    versionId: params.loaded.versionId,
    status: params.status,
    totalSteps: params.counters.totalSteps,
    llmCalls: params.counters.llmCalls,
    toolCalls: params.counters.toolCalls,
    promptTokens: params.counters.promptTokens,
    completionTokens: params.counters.completionTokens,
    costYuan: Number(params.counters.costYuan.toFixed(6)),
    durationMs,
    errorCode: params.error ? params.error.code : null,
    errorMessage: params.error ? `[${params.error.code}] ${params.error.errorCode}: ${params.error.message}` : null,
    output: params.output,
    fallbackRequired,
    cycleDetected: params.cycleDetected,
  };
}

export interface RunWorkflowOptions {
  workflowKey: string;
  userId: number;
  input?: Record<string, any>;
  bizKey?: string | null;
  triggerType?: 'MANUAL' | 'API' | 'SCHEDULED';
  /** 显式指定版本（默认取 current_version_id） */
  versionId?: number;
}

/**
 * 手动/接口触发一次工作流执行
 * 顺序：读配置 → 加载定义（含类型校验）→ 建 run → 执行
 */
export async function runWorkflow(options: RunWorkflowOptions): Promise<WorkflowRunOutcome> {
  const config = await loadEngineConfig();
  const loaded = await loadWorkflowByKey(options.workflowKey, options.versionId);
  assertHandlers(loaded.definition);

  const { runId, runNo } = await aiWorkflowRunService.createRun({
    workflowId: loaded.workflowId,
    versionId: loaded.versionId,
    triggerType: options.triggerType || 'MANUAL',
    userId: options.userId,
    bizKey: options.bizKey ?? null,
  });

  return executeCore({
    loaded,
    runId,
    runNo,
    userId: options.userId,
    bizKey: options.bizKey ?? null,
    input: options.input && typeof options.input === 'object' ? options.input : {},
    config,
    resumeOutputs: {},
    isResume: false,
  });
}

/** 定义期前置校验：handler 未注册在发布前就拒绝，不等到运行时 */
function assertHandlers(definition: WorkflowDefinition): void {
  for (const node of definition.nodes) {
    if (node.nodeType === 'rule') {
      if (!getRuleHandler(String(node.handlerKey ?? ''))) {
        throw WorkflowError.from(ENGINE_ERRORS.MISSING_HANDLER, `rule handler 未注册: ${node.nodeKey} / ${node.handlerKey}`);
      }
    }
    if (node.nodeType === 'tool' && !String(node.handlerKey ?? '').trim()) {
      throw WorkflowError.from(ENGINE_ERRORS.MISSING_HANDLER, `tool 节点缺少 handler_key: ${node.nodeKey}`);
    }
  }
}

/**
 * 续跑：从第一个未完成节点继续，已 SUCCESS 节点不重跑
 * 只允许 INTERRUPTED / FAILED 的 run 续跑。
 */
export async function resumeWorkflowRun(runId: number): Promise<WorkflowRunOutcome> {
  const run = await aiWorkflowRunService.getRunById(runId);
  if (!run) {
    throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `执行记录不存在: runId=${runId}`);
  }
  if (run.status !== 'INTERRUPTED' && run.status !== 'FAILED') {
    throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, `仅 INTERRUPTED / FAILED 的执行可续跑，当前状态 ${run.status}`);
  }

  const loaded = await loadWorkflowByIds(Number(run.workflowId), Number(run.versionId));
  assertHandlers(loaded.definition);
  const config = await loadEngineConfig();
  const resumeOutputs = await aiWorkflowRunService.getSuccessfulOutputs(runId);
  const input = await aiWorkflowRunService.getRunInput(runId);

  return executeCore({
    loaded,
    runId: Number(run.id),
    runNo: run.runNo,
    userId: Number(run.triggerUserId),
    bizKey: run.bizKey ?? null,
    input,
    config,
    resumeOutputs,
    isResume: true,
  });
}

/** 取消：直接 abort 运行中的 controller，引擎按 CANCELLED 收尾 */
export function cancelWorkflowRun(runId: number): boolean {
  const controller = getRunController(runId);
  if (!controller) return false;
  controller.abort();
  logger.info(`[ai-workflow] 已请求取消执行: runId=${runId}`);
  return true;
}

/** 当前注册的 rule handler key（供测试/诊断） */
export function listRuleHandlerKeys(): string[] {
  return Object.keys(RULE_HANDLERS);
}
