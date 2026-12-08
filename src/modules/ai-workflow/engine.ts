import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../config/database.js';
import { aiWorkflows, aiWorkflowVersions } from '../../db/schema.js';
import { sysConfigService } from '../../services/sysConfig.service.js';
import { aiWorkflowRunService } from '../../services/aiWorkflowRun.service.js';
import { logger } from '../../utils/logger.js';
import { executeTool } from './handlers/tool.handler.js';
import { getRuleHandler, RULE_HANDLERS } from './handlers/rule.handlers.js';
import { executeWriteNode } from './handlers/write.handlers.js';
import { getWriteHandler } from './writeRegistry.js';
import { selectBranchEdge } from './handlers/branch.handlers.js';
import { assertNodeSemantics, normalizeDefinition, resolveBatchContainer, type BatchContainerInfo } from './definition.js';
import { buildApprovalOutput, prepareApprovalGate, throwApprovalFailure } from './approval.js';
import {
  aggregateBatchResults,
  batchFailureItem,
  normalizeBatchConfig,
  padFatalBatchResults,
  resolveBatchConcurrency,
  resolveBatchItems,
  type BatchNodeConfig,
} from './batch.js';
import { executeLlmNode } from './handlers/llm.handler.js';
import { executeValidateNode } from './handlers/validate.handler.js';
import { workflowNodeHandler } from './handlers/workflow.handler.js';
import { preflightLlmQuota } from './preflight.js';
import { preflightDailyQuota } from './dailyQuota.js';
import { resolveModeLlmCallFactor } from './llmCallFactor.js';
import {
  applyVariableWrites,
  collectVariableWrites,
  fallbackOutputOf,
  isWriteGuarded,
  resolveEffectiveLimits,
  resolveNodeInputs,
  resolveOnErrorPolicy,
  type EffectiveLimits,
} from './runtime.js';
import { getRunController, registerRun, unregisterRun } from './runRegistry.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type EngineConfig,
  type NodeContext,
  type NodeExecutionResult,
  type NodeMetrics,
  type NodeProposal,
  type RunStatus,
  type WorkflowDefinition,
  type WorkflowEdgeDef,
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
  nodeTimeoutMs: 60000,
  nodeMaxRetry: 1,
  maxSteps: 20,
  maxLlmCalls: 4,
  // 未配置全局成本上限 = 不限；老流程不配 limits 时行为与今天完全一致
  maxCostYuan: null,
  fallbackPolicy: 'legacy_on_error',
};

/** 大字段落 trace 前截断，避免超大对象撑爆 MEDIUMTEXT */
const TRACE_JSON_LIMIT = 20000;
const TRACE_SUMMARY_LIMIT = 500;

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

/** 可选数值配置：未配置（空）返回 null，非法值告警后也按「未配置」处理 */
function parseOptionalNumber(raw: string | undefined, label: string): number | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < 0) {
    logger.warn(`[ai-workflow] 配置 ${label} 非法（${raw}），按未配置处理`);
    return null;
  }
  return parsed;
}

/**
 * 批量读取 ai_workflow_* 配置（每次执行前读，不做进程内缓存，保证开关即时生效）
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

  const writeSwitches: Record<string, string> = {};
  for (const [key, value] of map.entries()) {
    if (key.startsWith('ai_workflow_') && key.endsWith('_write_enabled')) {
      writeSwitches[key] = value;
    }
  }

  return {
    nodeTimeoutMs: parsePositiveInt(map.get('ai_workflow_node_timeout_ms'), ENGINE_DEFAULTS.nodeTimeoutMs, 'node_timeout_ms'),
    nodeMaxRetry: parsePositiveInt(map.get('ai_workflow_node_max_retry'), ENGINE_DEFAULTS.nodeMaxRetry, 'node_max_retry'),
    maxSteps: parsePositiveInt(map.get('ai_workflow_max_steps'), ENGINE_DEFAULTS.maxSteps, 'max_steps') || ENGINE_DEFAULTS.maxSteps,
    maxLlmCalls: parsePositiveInt(map.get('ai_workflow_max_llm_calls'), ENGINE_DEFAULTS.maxLlmCalls, 'max_llm_calls') || ENGINE_DEFAULTS.maxLlmCalls,
    // 该键非必配（165 未 seed）：不配置 = 不限，保证老流程数值与今天完全相同
    maxCostYuan: parseOptionalNumber(map.get('ai_workflow_max_cost_yuan'), 'max_cost_yuan'),
    fallbackPolicy,
    writeSwitches,
  };
}

/**
 * 写开关判定（M2）：ai_workflow_<workflowKey>_write_enabled，缺省=关。
 * 与「总开关 → 链路开关」是「与」关系：本函数只管第三层，前两层由 rollout 层在调用前判定。
 */
export function isWriteSwitchEnabled(config: EngineConfig, workflowKey: string): boolean {
  const raw = String(config.writeSwitches?.[`ai_workflow_${workflowKey}_write_enabled`] ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1';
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

/** 单出边：取第一条出边的目标；走到多出边说明不是 P0 定义 */
function nextNodeKey(node: WorkflowNodeDef, nextMap: Map<string, string>): string | null {
  return nextMap.get(node.nodeKey) ?? (node.nextNodeKey ? String(node.nextNodeKey) : null);
}

interface BatchNodeParams {
  node: WorkflowNodeDef;
  def: WorkflowDefinition;
  runId: number;
  workflowId: number;
  versionId: number;
  workflowKey: string;
  userId: number;
  bizKey?: string | null;
  input: Record<string, any>;
  config: EngineConfig;
  /** 全局 ai_workflow_max_llm_calls 原值，仅用于把配额来源写进报错文案 */
  globalMaxLlmCalls: number;
  limits: EffectiveLimits;
  counters: Counters;
  vars: Record<string, any>;
  signal: AbortSignal;
  shadowMode: boolean;
  /** 写守卫是否生效（影子 run 或写开关关闭）；容器子节点必须继承 */
  writeGuarded?: boolean;
  writeBlockReasons?: string[];
  isResume: boolean;
  /** 主循环已为该 batch 节点分配的步序号（容器步骤行直接复用，避免序号空洞） */
  stepSeq: number;
  allocStepSeq: () => number;
}

/**
 * C-C2 批量容器执行器
 *
 * 逐项跑容器子图（入口 → 出口），并发上限来自 config.concurrency / limits.maxConcurrency / 4；
 * 每项的子节点 trace 带 iteration_no / iteration_key / parent_step_id；
 * 单项失败按 onItemError 处理并保留 {_error} 下标；取消沿 attemptsSignal 传播到在跑子节点。
 */
async function executeBatchNode(params: BatchNodeParams): Promise<NodeExecutionResult> {
  const { node, def, counters, config, limits } = params;
  const batchConfig: BatchNodeConfig = normalizeBatchConfig(node);
  const container: BatchContainerInfo = resolveBatchContainer(node.nodeKey, def);
  const items = resolveBatchItems(node, batchConfig, { vars: params.vars, input: params.input }, limits.batchMaxItems);
  const concurrency = resolveBatchConcurrency(batchConfig, limits.maxConcurrency);
  const nodeMap = new Map<string, WorkflowNodeDef>();
  const nextMap = new Map<string, string>();
  for (const item of def.nodes) nodeMap.set(item.nodeKey, item);
  for (const edge of def.edges) {
    if (!nextMap.has(edge.from)) nextMap.set(edge.from, edge.to);
  }

  const startedAt = new Date();
  const startMs = Date.now();
  // C-C5：resume 找到上次未完成的容器步骤行，复用其 id 作为子步骤 parent_step_id
  let parentStepId: number | null = null;
  let completedItems = new Map<number, any>();
  if (params.isResume) {
    const open = await aiWorkflowRunService.findOpenBatchStep(params.runId, node.nodeKey);
    if (open) {
      parentStepId = open.id;
      const steps = await aiWorkflowRunService.getIterationSteps(open.id);
      const exitSteps = steps.filter((step) => step.nodeKey === container.exitKey
        && step.status === 'SUCCESS' && step.iterationNo !== null);
      completedItems = new Map<number, any>();
      for (const step of exitSteps) {
        let output: any = null;
        try {
          output = step.outputJson ? JSON.parse(step.outputJson) : null;
        } catch {
          output = null;
        }
        completedItems.set(Number(step.iterationNo), output);
      }
    }
  }
  if (parentStepId === null) {
    parentStepId = await aiWorkflowRunService.createStepRun({
      runId: params.runId,
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      handlerKey: node.handlerKey ?? null,
      seq: params.stepSeq,
      status: 'RUNNING',
      attemptNo: 1,
      inputSummary: truncate(`batch:${node.nodeKey} items=${items.length} concurrency=${concurrency}`, TRACE_SUMMARY_LIMIT),
      inputJson: safeJson({ nodeKey: node.nodeKey, sourceVar: batchConfig.sourceVar, total: items.length, concurrency,
        aggregate: batchConfig.aggregate, onItemError: batchConfig.onItemError }),
      durationMs: 0,
      startedAt,
    });
  }

  const results: any[] = new Array(items.length);
  const notes: string[] = [];
  let partial = false;
  let shadowBlocked = 0;
  let nextIndex = 0;
  let aborted = false;

  const runItem = async (index: number): Promise<any> => {
    if (params.signal.aborted) throw WorkflowError.from(ENGINE_ERRORS.CANCELLED, '执行已取消');
    if (completedItems.has(index)) return completedItems.get(index);
    const iteration = { item: items[index], index, key: `${node.nodeKey}#${index}` };
    let cursor: string | null = container.entryKey;
    let prev: any = undefined;
    let itemOutput: any = undefined;
    const guard = new Set<string>();
    while (cursor) {
      if (params.signal.aborted) throw WorkflowError.from(ENGINE_ERRORS.CANCELLED, '执行已取消');
      if (!container.memberSet.has(cursor)) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `容器 ${node.nodeKey} 内节点 ${cursor} 试图离开容器`);
      }
      if (guard.has(cursor)) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `容器 ${node.nodeKey} 内出现环: ${cursor}`);
      }
      guard.add(cursor);
      const current = nodeMap.get(cursor);
      if (!current) {
        throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `容器 ${node.nodeKey} 内边指向不存在的节点: ${cursor}`);
      }
      if (counters.totalSteps >= config.maxSteps) {
        throw WorkflowError.from(ENGINE_ERRORS.MAX_STEPS,
          `超过最大步数 max_steps=${config.maxSteps}（容器 ${node.nodeKey} 第 ${index} 项，节点 ${current.nodeKey}）`);
      }
      if (config.maxCostYuan !== null && counters.costYuan >= config.maxCostYuan) {
        throw WorkflowError.from(ENGINE_ERRORS.MAX_COST_YUAN_EXCEEDED,
          `超过流程成本上限 maxCostYuan=${config.maxCostYuan}（容器 ${node.nodeKey} 第 ${index} 项，节点 ${current.nodeKey}）`);
      }
      counters.totalSteps += 1;
      const stepSeq = params.allocStepSeq();
      let result: NodeExecutionResult;
      let skipped = false;
      try {
        result = await executeNodeWithRetry(current, {
          runId: params.runId,
          workflowId: params.workflowId,
          versionId: params.versionId,
          workflowKey: params.workflowKey,
          userId: params.userId,
          bizKey: params.bizKey ?? null,
          input: params.input,
          prevOutput: prev,
          outputs: {},
          attemptsSignal: params.signal,
          config,
          globalMaxLlmCalls: params.globalMaxLlmCalls,
          llmLimitSource: params.limits.maxLlmCalls !== params.globalMaxLlmCalls ? 'definition' : 'global',
          counters,
          stepSeq,
          outgoingEdges: def.edges.filter((edge) => edge.from === current.nodeKey),
          vars: params.vars,
          iteration,
          iterationNo: index,
          iterationKey: iteration.key,
          parentStepId,
          shadowMode: params.shadowMode,
          writeGuarded: params.writeGuarded,
          writeBlockReasons: params.writeBlockReasons,
          attemptCounter: { next: 1 },
        });
      } catch (error) {
        const workflowError = normalizeError(error);
        if (NON_DEGRADABLE_ERROR_CODES.has(workflowError.errorCode)) {
          throw Object.assign(workflowError, { failedNodeKey: current.nodeKey });
        }
        const policy = resolveOnErrorPolicy(current, config.fallbackPolicy);
        if (policy === 'fail') {
          throw Object.assign(workflowError, { failedNodeKey: current.nodeKey });
        }
        partial = true;
        notes.push(`容器 ${node.nodeKey} 第 ${index} 项节点 ${current.nodeKey} ${workflowError.errorCode}，按 onError=${policy} 继续`);
        if (policy === 'skip') {
          skipped = true;
          result = { output: undefined };
        } else if (policy === 'continue') {
          result = { output: {} };
        } else {
          result = { output: fallbackOutputOf(current) };
        }
      }
      applyMetrics(counters, result.metrics);
      if (result.output && typeof result.output === 'object' && (result.output as any).shadowBlocked) shadowBlocked += 1;
      if (result.shadowBlockedCount) shadowBlocked += Number(result.shadowBlockedCount);
      if (config.maxCostYuan !== null && counters.costYuan > config.maxCostYuan) {
        throw WorkflowError.from(ENGINE_ERRORS.MAX_COST_YUAN_EXCEEDED,
          `超过流程成本上限 maxCostYuan=${config.maxCostYuan}（容器 ${node.nodeKey} 第 ${index} 项，节点 ${current.nodeKey}）`);
      }
      const output = result.output !== undefined ? result.output : prev;
      // branch 的输出只是选择决策（与主链同语义）：不覆盖 prevOutput，
      // 否则容器内下游节点（如 llm）会拿到 { branch: {...} } 而不是上游业务输出。
      if (!skipped && current.nodeType !== 'branch') prev = output;
      itemOutput = output;
      // C-C1：容器内部 branch 只允许在容器内短路（校验期已拦住出容器）
      if (current.nodeType === 'branch') {
        const target = String((result.output as any)?.branch?.nextNodeKey ?? '').trim();
        if (!target) {
          throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION,
            `容器 ${node.nodeKey} 内 branch 节点 ${current.nodeKey} 未产出下一节点`);
        }
        cursor = target;
      } else if (current.nodeKey === container.exitKey) {
        cursor = null;
      } else {
        cursor = nextNodeKey(current, nextMap);
      }
    }
    return itemOutput === undefined ? null : itemOutput;
  };

  const runner = async (): Promise<void> => {
    while (!aborted) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = await runItem(index);
      } catch (error) {
        const workflowError = normalizeError(error);
        // 取消 / 配额 / 契约错误：整批终止，不再启动新项
        const fatal = NON_DEGRADABLE_ERROR_CODES.has(workflowError.errorCode);
        const failPolicy = batchConfig.onItemError === 'fail';
        if (fatal || failPolicy) {
          aborted = true;
          results[index] = batchFailureItem(index, (error as any)?.failedNodeKey ?? node.nodeKey, workflowError);
          throw Object.assign(workflowError, {
            errorCode: failPolicy && !fatal ? ENGINE_ERRORS.BATCH_ITEM_FAILED.errorCode : workflowError.errorCode,
            message: failPolicy && !fatal
              ? `BATCH_ITEM_FAILED: 容器 ${node.nodeKey} 第 ${index} 项失败（${workflowError.errorCode}），onItemError=fail`
              : workflowError.message,
            failedNodeKey: node.nodeKey,
          });
        }
        // C-C3：失败项保留下标占位，数组长度不变；nodeKey 指向真正失败的子节点，便于定位
        partial = true;
        let placeholder: any;
        const failedNodeKey = String((error as any)?.failedNodeKey ?? node.nodeKey);
        if (batchConfig.onItemError === 'fallback') {
          const failingNode = nodeMap.get(failedNodeKey);
          placeholder = failingNode ? fallbackOutputOf(failingNode) : batchFailureItem(index, failedNodeKey, workflowError);
        } else {
          placeholder = batchFailureItem(index, failedNodeKey, workflowError);
        }
        results[index] = placeholder;
        notes.push(`容器 ${node.nodeKey} 第 ${index} 项失败（${workflowError.errorCode} @ ${(error as any)?.failedNodeKey ?? node.nodeKey}），按 onItemError=${batchConfig.onItemError} 继续`);
      }
    }
  };

  const workers = new Array(Math.max(1, Math.min(concurrency, Math.max(items.length, 1)))).fill(0).map(() => runner());
  const settled = await Promise.allSettled(workers);
  const rejected = settled.find((item) => item.status === 'rejected');
  if (rejected && rejected.status === 'rejected') {
    const fatalError = normalizeError(rejected.reason);
    const failedNodeKey = String((rejected.reason as any)?.failedNodeKey ?? node.nodeKey);
    // 致命错误会中止后续项，但已完成项已经花过钱：补齐未启动项后聚合，
    // 把完整数组挂到错误上，供调用方回填成功项（否则 28 只成功会被整批标失败）。
    padFatalBatchResults(results, items.length, failedNodeKey, fatalError);
    const fatalAggregated = aggregateBatchResults(batchConfig.aggregate, results, items.length);
    await aiWorkflowRunService.updateStepRun(parentStepId, {
      status: 'FAILED',
      outputJson: safeJson(fatalAggregated.value),
      errorMessage: truncate(fatalError.message, 2000),
      errorCodeName: fatalError.errorCode,
      durationMs: Date.now() - startMs,
      finishedAt: new Date(),
    });
    throw Object.assign(fatalError, {
      batchOutput: fatalAggregated.value,
      failedNodeKey,
    });
  }

  const aggregated = aggregateBatchResults(batchConfig.aggregate, results, items.length);
  const failed = aggregated.summary.failed;
  await aiWorkflowRunService.updateStepRun(parentStepId, {
    status: 'SUCCESS',
    outputSummary: truncate(`batch:${node.nodeKey} success=${aggregated.summary.success} failed=${failed} concurrency=${concurrency}`, TRACE_SUMMARY_LIMIT),
    outputJson: safeJson(aggregated.value),
    durationMs: Date.now() - startMs,
    finishedAt: new Date(),
    shadowBlocked: shadowBlocked > 0,
    wouldWriteJson: shadowBlocked > 0 ? safeJson({ blockedNodes: shadowBlocked }) : null,
  });

  // 聚合结果（array 按输入序 / mergeByKey / summaryVar）由主循环按 outputs 写入 run 变量
  return {
    output: aggregated.value,
    partial: partial || failed > 0,
    notes,
    shadowBlockedCount: shadowBlocked,
  };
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
  // E2：默认执行路径只认 PUBLISHED 版本；指针由发布/回滚维护，这里再兜一道，防数据漂移
  if (versionId == null) {
    const [current] = await db
      .select({ status: aiWorkflowVersions.status, versionNo: aiWorkflowVersions.versionNo })
      .from(aiWorkflowVersions)
      .where(and(eq(aiWorkflowVersions.id, effectiveVersionId), isNull(aiWorkflowVersions.deletedAt)))
      .limit(1);
    if (!current) {
      throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `当前版本不存在: id=${effectiveVersionId}`);
    }
    if (current.status !== 'PUBLISHED') {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        `当前版本 v${current.versionNo} 状态为 ${current.status}，引擎只执行 PUBLISHED 版本（请先发布或回滚）`,
      );
    }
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

/**
 * 读取发布版工作流中 batch 节点的生效项数上限（config.maxItems ?? definition.limits.batchMaxItems）
 *
 * 为什么给调用方用：大数组入参（如关注股 77 项 > watchBatch.maxItems=48）会在引擎 fail_fast
 * 整批失败；调用方按本上限分批提交即可根治，且批大小跟随发布版定义，编辑器改配置无需改代码。
 * nodeKey 缺省取定义中第一个 batch 节点；无 batch 节点返回 null（调用方自行决定是否分批）。
 */
export async function resolveWorkflowBatchMaxItems(workflowKey: string, nodeKey?: string): Promise<number | null> {
  const loaded = await loadWorkflowByKey(workflowKey);
  const batchNode = (nodeKey
    ? loaded.definition.nodes.find((n) => n.nodeType === 'batch' && n.nodeKey === nodeKey)
    : loaded.definition.nodes.find((n) => n.nodeType === 'batch'));
  if (!batchNode) return null;
  const batchConfig = normalizeBatchConfig(batchNode);
  return batchConfig.maxItems ?? loaded.definition.limits?.batchMaxItems ?? null;
}

/**
 * branch 节点执行（C-B）
 *
 * 选边逻辑放在 branch.handlers.selectBranchEdge（纯函数，可离线单测）；
 * 这里只负责把决策包装成节点输出，写进 step trace 的 output_json。
 * 输出形如 { branch: { evaluated, matchedEdgeKey, nextNodeKey, defaulted, notEvaluated } }，
 * 可直接回答「求值了哪几条、哪条命中、其余未执行」。
 */
async function executeBranchNode(node: WorkflowNodeDef, ctx: NodeContext): Promise<NodeExecutionResult> {
  const decision = await selectBranchEdge(node, ctx.outgoingEdges ?? [], ctx);
  return { output: { branch: decision } };
}

/**
 * 影子执行：只描述「本来会写什么」，绝不调用真实 handler（C-D5）
 * 目标表写入行数恒为 0 的证据链：dispatchNode 在 writeEffect=true 时根本不会走到
 * executeTool / rule handler，所有副作用代码路径都被短路。
 */
async function proposeNodeWrite(node: WorkflowNodeDef, ctx: NodeContext): Promise<NodeProposal> {
  if (node.nodeType === 'rule') {
    // 写节点：走写注册表的 propose，返回可审计的完整提案（表/操作/行数/关键字段值）
    if (node.writeEffect === true) {
      const writeHandler = getWriteHandler(String(node.handlerKey ?? ''));
      if (writeHandler) {
        const proposal = await writeHandler.propose(node, ctx);
        return {
          nodeKey: node.nodeKey,
          nodeType: node.nodeType,
          handlerKey: node.handlerKey ?? null,
          target: proposal.targetTable,
          params: {
            writeKey: proposal.writeKey,
            operation: proposal.operation,
            affectedRows: proposal.affectedRows,
          },
          summary: proposal.summary,
          write: {
            targetTable: proposal.targetTable,
            operation: proposal.operation,
            keyFields: proposal.keyFields,
            proposedRows: proposal.proposedRows,
            affectedRows: proposal.affectedRows,
            wouldCreate: proposal.wouldCreate,
            wouldUpdate: proposal.wouldUpdate,
          },
        };
      }
      throw WorkflowError.from(
        ENGINE_ERRORS.MISSING_HANDLER,
        `写节点 handler 未注册: ${node.nodeKey} / ${node.handlerKey}（写能力只能通过源码注册）`,
      );
    }
    const handler = getRuleHandler(String(node.handlerKey ?? ''));
    if (handler?.propose) return handler.propose(node, ctx);
  }
  const config = (node.config || {}) as Record<string, any>;
  const isTool = node.nodeType === 'tool';
  return {
    nodeKey: node.nodeKey,
    nodeType: node.nodeType,
    handlerKey: node.handlerKey ?? null,
    target: isTool ? `tool:${node.handlerKey ?? ''}` : null,
    params: isTool && config.params && typeof config.params === 'object' ? config.params : config,
    summary: `影子模式拦截写副作用节点 ${node.nodeKey}（${node.nodeType}）`,
  };
}

/** 派发单个节点：未知类型/未注册 handler 一律 2001，不静默跳过 */
function readRuntimePath(expr: string, ctx: NodeContext): any {
  const text = String(expr ?? '').trim();
  if (!text) return undefined;
  const segments = text.split('.').map((item) => item.trim()).filter(Boolean);
  if (!segments.length) return undefined;
  let cursor: any;
  if (segments[0] === 'vars') cursor = ctx.vars ?? {};
  else if (segments[0] === 'input') cursor = ctx.input ?? {};
  else if (segments[0] === 'prevOutput') cursor = ctx.prevOutput ?? {};
  else return undefined;
  for (const segment of segments.slice(1)) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

async function dispatchNode(node: WorkflowNodeDef, ctx: NodeContext): Promise<NodeExecutionResult> {
  // 写守卫：影子 run 或写开关关闭时，writeEffect 节点只 propose，不执行真实 handler
  const guardReasons: string[] = ctx.writeBlockReasons?.length
    ? [...ctx.writeBlockReasons]
    : (ctx.shadowMode ? ['shadow_mode'] : []);
  if (isWriteGuarded(node, ctx.writeGuarded === true || guardReasons.length > 0)) {
    const proposal = await proposeNodeWrite(node, ctx);
    return { output: { shadowBlocked: true, writeBlockReasons: guardReasons, wouldWrite: proposal } };
  }
  switch (node.nodeType) {
    case 'start':
    case 'end':
      return { output: ctx.prevOutput !== undefined ? ctx.prevOutput : null };
    case 'branch':
      return executeBranchNode(node, ctx);
    case 'approval':
      // approval 由主循环的闸门逻辑处理（会挂起 run），走到 handler 说明定义/容器使用有误
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        `节点 ${node.nodeKey} (approval) 不能作为普通 handler 执行（不支持放在批量容器内）`,
      );
    case 'llm':
      return executeLlmNode(node, ctx);
    case 'validate':
      return executeValidateNode(node, ctx);
    case 'rule': {
      // 写节点：handlerKey 命中写注册表且 writeEffect=true 时才走写执行器。
      // 未标 writeEffect 的节点即使写了写 handler 也会落到下面 getRuleHandler 而 2001，不会静默写入。
      if (node.writeEffect === true) {
        return executeWriteNode(node, ctx);
      }
      const handler = getRuleHandler(String(node.handlerKey ?? ''));
      if (!handler) {
        throw WorkflowError.from(ENGINE_ERRORS.MISSING_HANDLER, `rule handler 未注册: ${node.handlerKey}`);
      }
      return handler(node, ctx);
    }
    case 'tool': {
      const config = (node.config || {}) as Record<string, any>;
      const staticKey = String(node.handlerKey ?? '').trim();
      const dynamicKey = config.toolKeyFrom
        ? String(readRuntimePath(config.toolKeyFrom, ctx) ?? '').trim()
        : '';
      const toolKey = staticKey || dynamicKey;
      if (!toolKey) {
        throw WorkflowError.from(
          ENGINE_ERRORS.MISSING_HANDLER,
          `tool 节点缺少 handler_key 或可解析的 toolKeyFrom: ${node.nodeKey}`,
        );
      }
      const params = config.paramsFrom
        ? (readRuntimePath(config.paramsFrom, ctx) ?? {})
        : ((config.params && typeof config.params === 'object') ? config.params : {});
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_INPUT,
          `tool 节点 ${node.nodeKey} 的参数不是对象（paramsFrom=${config.paramsFrom || '-'}）`,
        );
      }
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
    case 'workflow':
      return workflowNodeHandler(node, ctx);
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
  /** C-D5 影子执行 */
  shadowMode: boolean;
  /** 调用方按本次真实 N 预估的 LLM 调用次数（预检用，优先于引擎静态推算） */
  expectedLlmCalls?: number | null;
  /** 外部取消信号：转发给当前 run 的内部 controller */
  signal?: AbortSignal;
}

/**
 * 不允许被节点级 onError 吞掉的错误（配置/契约/配额类，降级只会把问题藏起来）
 */
const NON_DEGRADABLE_ERROR_CODES = new Set<string>([
  ENGINE_ERRORS.CANCELLED.errorCode,
  // 余额/鉴权/网络类供应商错误：继续扇出只会让每一项都失败，直接中止并保留已完成项
  ENGINE_ERRORS.LLM_PROVIDER_ERROR.errorCode,
  ENGINE_ERRORS.MAX_STEPS.errorCode,
  ENGINE_ERRORS.MAX_LLM_CALLS.errorCode,
  ENGINE_ERRORS.MAX_COST_YUAN_EXCEEDED.errorCode,
  ENGINE_ERRORS.QUOTA_PREFLIGHT_EXCEEDED.errorCode,
  ENGINE_ERRORS.UNKNOWN_NODE_TYPE.errorCode,
  ENGINE_ERRORS.MISSING_HANDLER.errorCode,
  ENGINE_ERRORS.INVALID_DEFINITION.errorCode,
  ENGINE_ERRORS.VAR_MISSING.errorCode,
  ENGINE_ERRORS.VAR_REDEFINED.errorCode,
  ENGINE_ERRORS.BRANCH_INPUT_MISSING.errorCode,
  ENGINE_ERRORS.BATCH_SOURCE_INVALID.errorCode,
  ENGINE_ERRORS.BATCH_MAX_ITEMS_EXCEEDED.errorCode,
  ENGINE_ERRORS.BATCH_ITEM_FAILED.errorCode,
  // 契约校验是硬闸门：不允许被 onError=skip/continue/fallback 吞掉
  ENGINE_ERRORS.OUTPUT_CONTRACT_INVALID.errorCode,
  // C-F：人工确认结论与提示词配置错误不允许被 onError 降级吞掉
  ENGINE_ERRORS.APPROVAL_REJECTED.errorCode,
  ENGINE_ERRORS.APPROVAL_TIMEOUT.errorCode,
  ENGINE_ERRORS.APPROVAL_FORBIDDEN.errorCode,
  ENGINE_ERRORS.APPROVAL_ALREADY_DECIDED.errorCode,
  ENGINE_ERRORS.APPROVAL_EXPIRED.errorCode,
  ENGINE_ERRORS.PROMPT_ASSET_NOT_FOUND.errorCode,
  ENGINE_ERRORS.PROMPT_ASSET_DISABLED.errorCode,
  ENGINE_ERRORS.PROMPT_VERSION_NOT_FOUND.errorCode,
  ENGINE_ERRORS.PROMPT_VAR_MISSING.errorCode,
]);

/**
 * 配额类错误：失败后**不回落** legacy。
 *
 * 回落只适用于「这条链路坏了、退回老路还能给出结果」的场景；
 * 配额触顶是「钱和规模」的问题，回落到老路径会再花一整轮，等于双倍付费。
 *
 * MAX_STEPS 为什么也算配额：本仓各链路的步数上界 = 图长度 + batchMaxItems × 容器 llm 成员数，
 * 是纯配置量（批量项数已被 batchMaxItems 封顶），不随行情数据临时波动；
 * 超步数几乎只能是定义/配额配置不匹配，回落只会把它掩盖成「系统慢了一下」。
 */
const QUOTA_BLOCKED_ERROR_CODES = new Set<string>([
  ENGINE_ERRORS.MAX_STEPS.errorCode,
  ENGINE_ERRORS.MAX_LLM_CALLS.errorCode,
  ENGINE_ERRORS.MAX_COST_YUAN_EXCEEDED.errorCode,
  ENGINE_ERRORS.QUOTA_PREFLIGHT_EXCEEDED.errorCode,
  ENGINE_ERRORS.QUOTA_DAILY_EXCEEDED.errorCode,
]);

/**
 * 允许触发节点失败回退的错误码。
 * 一期只开放输出契约校验：其它错误要么重试无意义，要么需要先确认回退段是否安全。
 */
const REWINDABLE_ERROR_CODES = new Set<string>([
  ENGINE_ERRORS.OUTPUT_CONTRACT_INVALID.errorCode,
]);

/**
 * 图内是否会真实消耗 LLM：llm 节点，或可能调起子工作流的 workflow 节点。
 * 行情数据工作流（market_*）只有 tool/branch/rule/end，不应受 LLM 日级配额约束。
 */
function definitionConsumesLlm(definition: WorkflowDefinition): boolean {
  return definition.nodes.some(
    (node) => node.nodeType === 'llm' || node.nodeType === 'workflow',
  );
}

/** 从 root 出发沿 edges 收集全部下游节点（含 root 自身） */
function collectDownstreamKeys(definition: WorkflowDefinition, root: string): Set<string> {
  const nextOf = new Map<string, string[]>();
  for (const edge of definition.edges) {
    nextOf.set(edge.from, [...(nextOf.get(edge.from) ?? []), edge.to]);
  }
  const seen = new Set<string>([root]);
  const queue = [root];
  while (queue.length) {
    const current = queue.shift() as string;
    for (const next of nextOf.get(current) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/** 命中回退条件时返回目标 nodeKey，否则返回 null */
function resolveRewindTarget(
  node: WorkflowNodeDef,
  error: WorkflowError,
  used: Map<string, number>,
): string | null {
  const target = String(node.rewindTo ?? '').trim();
  if (!target) return null;
  if (!REWINDABLE_ERROR_CODES.has(error.errorCode)) return null;
  const maxAttempts = Math.min(3, Math.max(1, Math.floor(Number(node.maxRewindAttempts ?? 1)) || 1));
  if ((used.get(node.nodeKey) ?? 0) >= maxAttempts) return null;
  return target;
}

/**
 * 主循环：顺序执行 + 超时重试 + 生效配额 + 节点级 onError + 变量快照 + 影子守卫 + resume
 */
async function executeCore(params: ExecuteCoreParams): Promise<WorkflowRunOutcome> {
  const { loaded, runId, runNo, userId, bizKey, input, config, resumeOutputs, isResume, shadowMode } = params;
  const { definition, workflowId, workflowKey, versionId } = loaded;
  const nodeMap = new Map<string, WorkflowNodeDef>();
  const nextMap = new Map<string, string>();
  /** 出边明细：branch 需要按 priority 逐条求值；非 branch 只用第一条（与 P0 行为一致） */
  const outEdgesMap = new Map<string, WorkflowEdgeDef[]>();
  const incoming = new Set<string>();
  for (const node of definition.nodes) nodeMap.set(node.nodeKey, node);
  for (const edge of definition.edges) {
    if (!nextMap.has(edge.from)) nextMap.set(edge.from, edge.to);
    outEdgesMap.set(edge.from, [...(outEdgesMap.get(edge.from) ?? []), edge]);
    incoming.add(edge.to);
  }

  const startNode = definition.nodes.find((node) => node.nodeType === 'start')
    || definition.nodes.find((node) => !incoming.has(node.nodeKey));
  if (!startNode) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '工作流没有 start 节点，也找不到入度为 0 的起点');
  }

  // C-D2：definition.limits > 全局 sys_configs > 内置默认；老定义全 null 时与今天数值一致
  const limits = resolveEffectiveLimits(definition, {
    maxSteps: config.maxSteps,
    maxLlmCalls: config.maxLlmCalls,
    maxCostYuan: config.maxCostYuan,
  });
  const effectiveConfig: EngineConfig = {
    ...config,
    maxSteps: limits.maxSteps,
    maxLlmCalls: limits.maxLlmCalls,
    maxCostYuan: limits.maxCostYuan,
  };

  // M2 写守卫：影子 run 或写开关关闭时，writeEffect 节点只产提案、不落业务表。
  // 两者同时命中时都记录，便于审计「到底是谁挡的」。
  const writeBlockReasons: string[] = [];
  if (shadowMode) writeBlockReasons.push('shadow_mode');
  if (!isWriteSwitchEnabled(effectiveConfig, workflowKey)) writeBlockReasons.push('write_switch_off');
  const writeGuarded = writeBlockReasons.length > 0;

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

  // C-B4：resume 先恢复变量快照与归属表，保证变量值与中断前一致
  const vars: Record<string, any> = {};
  const varOwners = new Map<string, string>();
  if (isResume) {
    const storedVars = await aiWorkflowRunService.getRunVars(runId);
    for (const item of storedVars) {
      vars[item.varName] = item.value;
      varOwners.set(item.varName, item.sourceNodeKey);
    }
  }

  const runStartedAt = Date.now();
  let currentNodeKey: string | null = startNode.nodeKey;
  let prevOutput: any = undefined;
  let finalOutput: any = null;
  let cycleDetected = false;
  let partial = false;
  let shadowBlocked = 0;
  const partialNotes: string[] = [];
  const visited = new Set<string>();
  let stepCursor = priorSteps;
  /**
   * 失败回退所需状态：
   * - prevOutputAtNode：节点首次执行前的上游输出快照，回退时恢复 prevOutput；
   * - rewindUsed：每个失败节点已用的回退次数；
   * - attemptCounters：每个节点的 trace attempt 计数器，回退后继续递增，避免 attemptNo 重复；
   * - rewindFeedback：当前回退轮次的纠偏信息，原失败节点成功后清除。
   */
  const prevOutputAtNode = new Map<string, any>();
  const rewindUsed = new Map<string, number>();
  const attemptCounters = new Map<string, { next: number }>();
  let rewindFeedback: NodeContext['rewindFeedback'] = null;

  const controller = registerRun(runId);
  const forwardAbort = () => controller.abort();
  if (params.signal?.aborted) forwardAbort();
  else params.signal?.addEventListener('abort', forwardAbort, { once: true });

  try {
    if (controller.signal.aborted) {
      throw WorkflowError.from(ENGINE_ERRORS.CANCELLED, '执行已取消');
    }
    await aiWorkflowRunService.markRunning(runId, currentNodeKey);

    // 开跑前配额预检：不够就一次 LLM 都不发（0 消耗），用独立错误码失败且不回落 legacy。
    // resume 跳过：上一进程已消耗的调用数未持久化到本次计数器，续跑只跑剩余项，
    // 用整批 N 再预检既不能反映剩余预算，也可能误拦本可完成的续跑；续跑仍受运行时闸门约束。
    if (!isResume) {
      // 日级闸门先判（自然日累计，默认不配置＝不限，关闭时零查询）：
      // 触顶直接 0 消耗失败，并归入配额类错误 → fallbackBlocked=true，调用方不得回落 legacy。
      //
      // 但行情数据获取类工作流（market_*) 全部是 tool/branch，maxLlmCalls=0，
      // 根本不会消耗 LLM；若对它们也套用「LLM 日级预算」，当天 AI 调用打满后
      // 所有行情取数都会被连带拒绝（QUOTA_DAILY_EXCEEDED），属于错误耦合。
      // 因此只有图内真正含 llm 节点（或可能调起子工作流的 workflow 节点）时才执行日级预检。
      const dailyQuotaApplicable =
        definitionConsumesLlm(definition) || (params.expectedLlmCalls ?? 0) > 0;
      if (dailyQuotaApplicable) {
        const daily = await preflightDailyQuota({ expectedLlmCalls: params.expectedLlmCalls ?? null });
        if (daily.exceeded) {
          throw WorkflowError.from(
            ENGINE_ERRORS.QUOTA_DAILY_EXCEEDED,
            `日级配额触顶（${daily.reason}）：${daily.detail}；已拒绝启动，本次 LLM 调用 0 次`,
          );
        }
      }
      // B0-1 口径统一：maxLlmCalls 与运行时闸门都按「节点尝试次数」计，
      // 预检不再乘多角色调用系数 K（否则 channel_holding_v1 / investment_event_v1 被必然误拦）。
      // expectedLlmCalls 仍透传，只用于日级配额与成本口径。
      const preflight = preflightLlmQuota({
        definition,
        input,
        expectedLlmCalls: params.expectedLlmCalls,
        maxLlmCalls: effectiveConfig.maxLlmCalls,
        batchMaxItems: limits.batchMaxItems,
      });
      if (preflight.exceeded) {
        throw WorkflowError.from(
          ENGINE_ERRORS.QUOTA_PREFLIGHT_EXCEEDED,
          `配额预检失败（${preflight.source}）：${preflight.detail}；已拒绝启动，本次 LLM 调用 0 次`,
        );
      }
    }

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
      // 回退快照必须在 resume 短路之前记录：resume 的节点被回退时同样需要恢复上游输出
      if (!prevOutputAtNode.has(node.nodeKey)) {
        prevOutputAtNode.set(node.nodeKey, prevOutput);
      }

      // resume：已 SUCCESS 的节点直接从 output_json 恢复，不重跑、不新增 trace
      if (isResume && Object.prototype.hasOwnProperty.call(resumeOutputs, node.nodeKey)) {
        prevOutput = resumeOutputs[node.nodeKey];
        if (node.nodeType === 'batch') {
          // 容器已整批完成：主链同样从容器出口往下走，绝不回到容器入口
          const container = resolveBatchContainer(node.nodeKey, definition);
          const exitNode = nodeMap.get(container.exitKey);
          cursor = exitNode ? nextNodeKey(exitNode, nextMap) : null;
        } else if (node.nodeType === 'branch') {
          /**
           * branch 是「决策节点」：resume 必须沿用上次记录的命中边，
           * 不能退回 nextMap 的第一条边，否则多分支流程续跑会走错分支
           * （例如总工作流拒绝渠道商子流程后错误地跑到做T子流程）。
           */
          const recorded = String((resumeOutputs[node.nodeKey] as any)?.branch?.nextNodeKey ?? '').trim();
          cursor = recorded || nextNodeKey(node, nextMap);
        } else {
          cursor = node.nodeType === 'end' ? null : nextNodeKey(node, nextMap);
        }
        continue;
      }

      if (visited.has(node.nodeKey)) cycleDetected = true;
      if (counters.totalSteps >= effectiveConfig.maxSteps) {
        throw WorkflowError.from(
          ENGINE_ERRORS.MAX_STEPS,
          `超过最大步数 max_steps=${effectiveConfig.maxSteps}（第 ${counters.totalSteps + 1} 步被截断${cycleDetected ? '，疑似 edges 成环' : ''}）`,
        );
      }
      // C-D2：成本上限硬停（进入节点前先看已有花费，避免超预算还继续跑）
      if (effectiveConfig.maxCostYuan !== null && counters.costYuan >= effectiveConfig.maxCostYuan) {
        throw WorkflowError.from(
          ENGINE_ERRORS.MAX_COST_YUAN_EXCEEDED,
          `超过流程成本上限 maxCostYuan=${effectiveConfig.maxCostYuan}（已花费 ${counters.costYuan}，节点 ${node.nodeKey}）`,
        );
      }

      // 步数在进入节点时即计数（重试不重复计步，失败的节点也算一步）
      counters.totalSteps += 1;
      const stepSeq = stepCursor + 1;
      stepCursor += 1;

      /**
       * C-F：approval 是「闸门」而不是 handler。
       * 首次进入 → 落待办并把 run 挂成 WAITING_APPROVAL；
       * 批准后 resume → 读到 APPROVED，记 SUCCESS trace 后继续（上游成功节点不重跑）；
       * 拒绝/超时 → 记 FAILED trace 并以明确 errorCode 结束 run。
       */
      if (node.nodeType === 'approval') {
        const approvalStartedAt = new Date();
        const gate = await prepareApprovalGate(node, {
          runId,
          workflowId,
          versionId,
          workflowKey,
          userId,
          bizKey,
          input,
          prevOutput,
          outputs: resumeOutputs,
          attemptNo: 1,
          signal: controller.signal,
          vars,
          resolvedInputs: resolveNodeInputs(node, { vars, input, iteration: {} }),
          iteration: {},
          shadowMode,
        });

        if (gate.kind === 'pending') {
          await aiWorkflowRunService.createStepRun({
            runId,
            nodeKey: node.nodeKey,
            nodeType: 'approval',
            handlerKey: null,
            seq: stepSeq,
            status: 'WAITING',
            attemptNo: 1,
            inputSummary: '等待人工确认',
            outputSummary: gate.approval.summaryPreview ?? null,
            outputJson: safeJson({
              approvalId: gate.approval.id,
              status: 'PENDING',
              prompt: gate.approval.promptText,
              summaryPreview: gate.approval.summaryPreview,
              approverUserIds: gate.approval.approverUserIds,
              approverRoles: gate.approval.approverRoles,
              expiresAt: gate.approval.expiresAt,
              onTimeout: gate.approval.onTimeout,
            }),
            durationMs: Date.now() - approvalStartedAt.getTime(),
            startedAt: approvalStartedAt,
            finishedAt: new Date(),
          });
          await aiWorkflowRunService.updateProgress(runId, snapshotProgress(counters, node.nodeKey));
          logger.info(`[ai-workflow] run ${runNo} 等待人工确认: node=${node.nodeKey} approvalId=${gate.approval.id}`);
          return await finishOutcome({
            runId, runNo, loaded, counters, runStartedAt, status: 'WAITING_APPROVAL',
            currentNodeKey: node.nodeKey, output: prevOutput, error: null, config: effectiveConfig,
            cycleDetected, notes: partialNotes, shadowBlocked,
          });
        }

        if (gate.kind === 'rejected' || gate.kind === 'timeout') {
          const reason = gate.kind === 'rejected'
            ? `人工确认被拒绝（approvalId=${gate.approval.id} decidedBy=${gate.approval.decidedBy ?? '-'}${gate.approval.decisionComment ? `：${gate.approval.decisionComment}` : ''}）`
            : `人工确认超时（approvalId=${gate.approval.id} timeout=${gate.approval.timeoutSeconds}s onTimeout=${gate.approval.onTimeout}）`;
          await aiWorkflowRunService.createStepRun({
            runId,
            nodeKey: node.nodeKey,
            nodeType: 'approval',
            handlerKey: null,
            seq: stepSeq,
            status: 'FAILED',
            attemptNo: 1,
            inputSummary: '人工确认',
            outputSummary: reason,
            outputJson: safeJson({ approvalId: gate.approval.id, status: gate.approval.status, onTimeout: gate.approval.onTimeout }),
            errorMessage: truncate(reason, 500),
            durationMs: Date.now() - approvalStartedAt.getTime(),
            startedAt: approvalStartedAt,
            finishedAt: new Date(),
          });
          throwApprovalFailure(gate, node.nodeKey);
        }

        const approvalOutput = buildApprovalOutput(gate, node.nodeKey);
        await aiWorkflowRunService.createStepRun({
          runId,
          nodeKey: node.nodeKey,
          nodeType: 'approval',
          handlerKey: null,
          seq: stepSeq,
          status: 'SUCCESS',
          attemptNo: 1,
          inputSummary: '人工确认',
          outputSummary: `decision=${approvalOutput.decision}`,
          outputJson: safeJson(approvalOutput),
          durationMs: Date.now() - approvalStartedAt.getTime(),
          startedAt: approvalStartedAt,
          finishedAt: new Date(),
        });
        visited.add(node.nodeKey);
        await aiWorkflowRunService.updateProgress(runId, snapshotProgress(counters, node.nodeKey));
        // 透明节点：决策记录在 trace，不覆盖 prevOutput，下游仍拿上游业务输出
        cursor = nextNodeKey(node, nextMap);
        currentNodeKey = cursor;
        continue;
      }

      let result: NodeExecutionResult = { output: undefined };
      let degradedPolicy: string | null = null;
      try {
        // C-C2：批量容器走独立执行器（逐项跑子图 + 并发上限 + 迭代 trace）
        if (node.nodeType === 'batch') {
          result = await executeBatchNode({
            node,
            def: definition,
            runId,
            workflowId,
            versionId,
            workflowKey,
            userId,
            bizKey,
            input,
            config: effectiveConfig,
            globalMaxLlmCalls: config.maxLlmCalls,
            limits,
            counters,
            vars,
            signal: controller.signal,
            shadowMode,
            writeGuarded,
            writeBlockReasons,
            isResume,
            stepSeq,
            allocStepSeq: () => {
              stepCursor += 1;
              return stepCursor;
            },
          });
        } else {
          const attemptCounter = attemptCounters.get(node.nodeKey) ?? { next: 1 };
          attemptCounters.set(node.nodeKey, attemptCounter);
          result = await executeNodeWithRetry(node, {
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
            config: effectiveConfig,
            globalMaxLlmCalls: config.maxLlmCalls,
            llmLimitSource: limits.maxLlmCalls !== config.maxLlmCalls ? 'definition' : 'global',
            counters,
            stepSeq,
            outgoingEdges: outEdgesMap.get(node.nodeKey) ?? [],
            vars,
            iteration: {},
            shadowMode,
            writeGuarded,
            writeBlockReasons,
            attemptCounter,
            rewindFeedback,
          });
        }
      } catch (error) {
        const workflowError = normalizeError(error);

        // 失败回退优先于不可降级/onError 判定：先按节点配置回到上游节点重跑
        const rewindTarget = resolveRewindTarget(node, workflowError, rewindUsed);
        if (rewindTarget) {
          const used = (rewindUsed.get(node.nodeKey) ?? 0) + 1;
          rewindUsed.set(node.nodeKey, used);
          rewindFeedback = {
            sourceNodeKey: node.nodeKey,
            errorCode: workflowError.errorCode,
            message: workflowError.message,
            attempt: used,
            rewindTo: rewindTarget,
          };
          // 清掉回退段内节点的旧输出/已访问标记/快照，等价于「从 target 重新开始」
          const segment = collectDownstreamKeys(definition, rewindTarget);
          const restoredPrev = prevOutputAtNode.get(rewindTarget);
          for (const key of segment) {
            delete resumeOutputs[key];
            visited.delete(key);
            prevOutputAtNode.delete(key);
          }
          prevOutput = restoredPrev;
          cursor = rewindTarget;
          currentNodeKey = rewindTarget;
          logger.warn(
            `[ai-workflow] run ${runNo} 失败回退: ${node.nodeKey} -> ${rewindTarget}`
            + `（第 ${used} 次，${workflowError.errorCode}）: ${workflowError.message}`,
          );
          continue;
        }

        // 取消 / 配额 / 契约错误：无论节点 onError 怎么配都必须终止
        if (NON_DEGRADABLE_ERROR_CODES.has(workflowError.errorCode)) {
          throw Object.assign(workflowError, { failedNodeKey: node.nodeKey });
        }
        degradedPolicy = resolveOnErrorPolicy(node, effectiveConfig.fallbackPolicy);
        if (degradedPolicy === 'fail') {
          throw Object.assign(workflowError, { failedNodeKey: node.nodeKey });
        }
        // C-D1：skip / continue / fallback 后继续，run 整体记 PARTIAL（不算成功，也不回落旧路径）
        partial = true;
        partialNotes.push(`节点 ${node.nodeKey} ${workflowError.errorCode}，按 onError=${degradedPolicy} 继续`);
        if (degradedPolicy === 'skip') {
          result = { output: undefined };
        } else if (degradedPolicy === 'continue') {
          result = { output: {} };
        } else {
          result = { output: fallbackOutputOf(node) };
        }
      }

      visited.add(node.nodeKey);
      applyMetrics(counters, result.metrics);
      // 原失败节点再次执行并成功：本轮纠偏结束，后续节点不再重复追加纠偏提示
      if (rewindFeedback && node.nodeKey === rewindFeedback.sourceNodeKey) {
        rewindFeedback = null;
      }

      /**
       * 跨层等待：子工作流挂起在人工确认。
       * 这里必须抢在 prevOutput / 变量写入之前返回，否则父流程会把「未完成」当成正常输出继续往下走。
       * step 记 WAITING（不是 SUCCESS），所以父 run resume 时该节点会重新执行，
       * 由 workflow handler 复用已完成的子 run，不会重复建 run / 重复扣费。
       */
      if (result.suspend) {
        const suspendStartedAt = new Date();
        const summary = `等待子工作流确认（childRunId=${result.suspend.childRunId}）`;
        await aiWorkflowRunService.createStepRun({
          runId,
          nodeKey: node.nodeKey,
          nodeType: node.nodeType,
          handlerKey: node.handlerKey ?? null,
          seq: stepSeq,
          status: 'WAITING',
          attemptNo: 1,
          inputSummary: '等待子工作流确认',
          outputSummary: summary,
          outputJson: safeJson({
            childRunId: result.suspend.childRunId,
            approvalId: result.suspend.approvalId,
            status: 'WAITING_APPROVAL',
          }),
          durationMs: Date.now() - suspendStartedAt.getTime(),
          startedAt: suspendStartedAt,
          finishedAt: new Date(),
        });
        await aiWorkflowRunService.updateProgress(runId, snapshotProgress(counters, node.nodeKey));
        logger.info(`[ai-workflow] run ${runNo} 等待子工作流: node=${node.nodeKey} childRunId=${result.suspend.childRunId}`);
        return await finishOutcome({
          runId, runNo, loaded, counters, runStartedAt, status: 'WAITING_APPROVAL',
          currentNodeKey: node.nodeKey, output: result.output, error: null, config: effectiveConfig,
          cycleDetected, notes: partialNotes, shadowBlocked,
        });
      }

      if (result.partial) {
        partial = true;
        if (result.notes?.length) partialNotes.push(...result.notes);
      }
      if (result.shadowBlockedCount) shadowBlocked += Number(result.shadowBlockedCount);
      if (result.output && typeof result.output === 'object' && (result.output as any).shadowBlocked) {
        shadowBlocked += 1;
      }
      // 成本超限：节点已花出去的钱不可能退回，硬停并允许 resume
      if (effectiveConfig.maxCostYuan !== null && counters.costYuan > effectiveConfig.maxCostYuan) {
        throw WorkflowError.from(
          ENGINE_ERRORS.MAX_COST_YUAN_EXCEEDED,
          `超过流程成本上限 maxCostYuan=${effectiveConfig.maxCostYuan}（已花费 ${counters.costYuan}，节点 ${node.nodeKey}）`,
        );
      }

      const output = result.output !== undefined ? result.output : prevOutput;
      const isBranch = node.nodeType === 'branch';
      const skipped = degradedPolicy === 'skip';
      if (!isBranch && !skipped) {
        prevOutput = output;
        currentOutputs(resumeOutputs, node.nodeKey, output);
      }

      // C-B3/B4：写变量（skip 不产出变量；continue/fallback 产出占位或兜底值）
      if (node.outputs?.length && !skipped) {
        const writes = degradedPolicy === 'continue'
          ? Object.fromEntries(node.outputs.map((name) => [name, {}]))
          : collectVariableWrites(node, output, varOwners);
        applyVariableWrites(node, writes, vars, varOwners);
        for (const [name, value] of Object.entries(writes)) {
          await aiWorkflowRunService.upsertRunVar(runId, name, value, node.nodeKey);
        }
      }

      await aiWorkflowRunService.updateProgress(runId, snapshotProgress(counters, node.nodeKey));

      if (node.nodeType === 'end') {
        finalOutput = output;
        currentNodeKey = null;
        cursor = null;
      } else if (node.nodeType === 'batch') {
        // C-C2：容器内部图已在 executeBatchNode 里跑完，主链从「容器出口」的唯一出边继续
        const container = resolveBatchContainer(node.nodeKey, definition);
        const exitNode = nodeMap.get(container.exitKey);
        if (!exitNode) {
          throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION,
            `批量容器 ${node.nodeKey} 的出口节点不存在: ${container.exitKey}`);
        }
        cursor = nextNodeKey(exitNode, nextMap);
        currentNodeKey = cursor;
      } else if (isBranch) {
        // branch 的输出只是选择决策（记录在 trace），不覆盖 prevOutput，下游仍拿上游业务输出
        const target = String((result.output as any)?.branch?.nextNodeKey ?? '').trim();
        if (!target) {
          throw WorkflowError.from(
            ENGINE_ERRORS.INVALID_DEFINITION,
            `branch 节点 ${node.nodeKey} 未产出下一节点（trace 见 output_json.branch）`,
          );
        }
        cursor = target;
        currentNodeKey = target;
      } else {
        cursor = nextNodeKey(node, nextMap);
        currentNodeKey = cursor;
      }
    }

    // 没有 end 节点时按「隐式结束」处理（单出边走完即成功）
    const successOutcome = await finishOutcome({
      runId, runNo, loaded, counters, runStartedAt, status: partial ? 'PARTIAL' : 'SUCCESS',
      currentNodeKey: null, output: finalOutput, error: null, config: effectiveConfig, cycleDetected,
      notes: partialNotes, shadowBlocked,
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
      config: effectiveConfig,
      cycleDetected,
      notes: partialNotes,
      shadowBlocked,
    });
    return outcome;
  } finally {
    params.signal?.removeEventListener('abort', forwardAbort);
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
  /** 全局 ai_workflow_max_llm_calls 原值，仅用于把配额来源写进报错文案 */
  globalMaxLlmCalls: number;
  /** 当前生效的 maxLlmCalls 来自工作流定义还是全局配置 */
  llmLimitSource: 'definition' | 'global';
  counters: Counters;
  stepSeq: number;
  /** 本节点出边（branch 求值用；其他类型用不到） */
  outgoingEdges: WorkflowEdgeDef[];
  /** C-B3：run 级变量快照（只读） */
  vars: Record<string, any>;
  /** C-C 预留：迭代作用域（单节点执行为空对象） */
  iteration: { item?: any; index?: number; key?: string };
  /** C-C5：迭代 trace 列（容器子节点必填；主链节点为 null） */
  iterationNo?: number | null;
  iterationKey?: string | null;
  parentStepId?: number | null;
  /** C-D5 影子执行 */
  shadowMode: boolean;
  /** M2 写守卫（影子 或 写开关关闭） */
  writeGuarded?: boolean;
  writeBlockReasons?: string[];
  /** 跨尝试/跨回退共用的 attempt 计数器，保证 trace attemptNo 不重复 */
  attemptCounter: { next: number };
  /** 当前回退轮次的纠偏信息（仅 llm handler 消费） */
  rewindFeedback?: NodeContext['rewindFeedback'];
}

/**
 * trace 附加列：影子拦截 / 写副作用 / branch 命中边
 * 统一在这里算，避免 4 处 createStepRun 各自漏字段。
 */
function traceFlags(node: WorkflowNodeDef, output: any, shadowMode: boolean): {
  writeEffect: boolean;
  shadowBlocked: boolean;
  wouldWriteJson: string | null;
  edgeKey: string | null;
} {
  // 影子模式与写开关关闭都会让 writeEffect 节点走 propose 分支，
  // 因此只看 output.shadowBlocked，不再依赖 shadowMode 入参（保留入参兼容旧调用）。
  const shadowBlocked = Boolean(node.writeEffect === true
    && output && typeof output === 'object' && (output as any).shadowBlocked);
  const matchedEdgeKey = node.nodeType === 'branch'
    ? String((output as any)?.branch?.matchedEdgeKey ?? '').trim()
    : '';
  return {
    writeEffect: node.writeEffect === true,
    shadowBlocked,
    wouldWriteJson: shadowBlocked ? safeJson(output) : null,
    edgeKey: matchedEdgeKey || null,
  };
}

/**
 * C-F：把「本次用了哪版提示词」落到 step trace。
 * 成功/业务阻断/失败三条路径都要带上，否则失败 run 就回答不了用了哪版资产。
 */
function promptTraceFields(usage: NodeContext['promptUsage']): {
  promptAssetKey?: string;
  promptAssetVersionId?: number;
  promptAssetVersionNo?: number;
} {
  if (!usage) return {};
  return {
    promptAssetKey: usage.assetKey,
    promptAssetVersionId: usage.versionId,
    promptAssetVersionNo: usage.versionNo,
  };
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
    // attemptNo 跨重试与跨回退持续递增，保证 trace 不出现重复 (node, attempt)
    const attemptNo = params.attemptCounter.next;
    params.attemptCounter.next += 1;
    // LLM 配额在调用前拦截：超限即终止，不产生真实费用（仍落一条 FAILED trace，保证节点 trace 完整）
    if (node.nodeType === 'llm') {
      if (params.counters.llmAttempts >= params.config.maxLlmCalls) {
        const limitSource = params.llmLimitSource === 'definition'
          ? '工作流定义 limits.maxLlmCalls'
          : '全局 ai_workflow_max_llm_calls';
        lastError = WorkflowError.from(
          ENGINE_ERRORS.MAX_LLM_CALLS,
          `超过 LLM 调用上限 maxLlmCalls=${params.config.maxLlmCalls}`
            + `（来源：${limitSource}；全局值 ${params.globalMaxLlmCalls}）（节点 ${node.nodeKey}）`,
        );
        const blockedAt = new Date();
        await aiWorkflowRunService.createStepRun({
          runId: params.runId,
          nodeKey: node.nodeKey,
          nodeType: node.nodeType,
          handlerKey: node.handlerKey ?? null,
          seq: params.stepSeq,
          status: 'FAILED',
          attemptNo: attemptNo,
          iterationNo: params.iterationNo ?? null,
          iterationKey: params.iterationKey ?? null,
          parentStepId: params.parentStepId ?? null,
          inputSummary: truncate(`${node.nodeType}:${node.nodeKey} 命中 LLM 调用上限`, TRACE_SUMMARY_LIMIT),
          outputSummary: truncate(`[${lastError.code}] ${lastError.errorCode}`, TRACE_SUMMARY_LIMIT),
          inputJson: safeJson({ nodeKey: node.nodeKey, attemptNo: attemptNo, quota: params.config.maxLlmCalls }),
          outputJson: null,
          errorMessage: truncate(`[${lastError.code}] ${lastError.errorCode}: ${lastError.message}`, 2000),
          errorCodeName: lastError.errorCode,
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
      attemptNo: attemptNo,
      signal: attemptController.signal,
      outgoingEdges: params.outgoingEdges,
      vars: params.vars,
      iteration: params.iteration,
      shadowMode: params.shadowMode,
      writeGuarded: params.writeGuarded,
      writeBlockReasons: params.writeBlockReasons,
      rewindFeedback: params.rewindFeedback ?? null,
    };
    const inputTrace = {
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      handlerKey: node.handlerKey ?? null,
      attemptNo: attemptNo,
      input: params.input,
      prevOutput: params.prevOutput,
      config: node.config ?? null,
      rewind: params.rewindFeedback ?? undefined,
    };

    try {
      // C-B3：inputs 白名单映射先解析；缺变量在进入 handler 前抛 VAR_MISSING（带 node/var/source）
      ctx.resolvedInputs = resolveNodeInputs(node, {
        vars: params.vars,
        input: params.input,
        iteration: params.iteration,
      });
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
          attemptNo: attemptNo,
          iterationNo: params.iterationNo ?? null,
          iterationKey: params.iterationKey ?? null,
          parentStepId: params.parentStepId ?? null,
          inputSummary: truncate(`${node.nodeType}:${node.nodeKey} ${safeJson(inputTrace)}`, TRACE_SUMMARY_LIMIT),
          outputSummary: truncate(result.block.message, TRACE_SUMMARY_LIMIT),
          inputJson: safeJson(inputTrace),
          outputJson: safeJson(result.output),
          errorMessage: truncate(`[${blockError.code}] ${blockError.errorCode}: ${blockError.message}`, 2000),
          errorCodeName: blockError.errorCode,
          ...traceFlags(node, result.output, params.shadowMode),
          ...promptTraceFields(ctx.promptUsage),
          durationMs,
          startedAt,
          finishedAt: new Date(),
        });
        break;
      }
      // 跨层等待：suspend 的节点不能落 SUCCESS trace，否则 resume 会把它当成已完成节点跳过，
      // 父流程就拿不到子流程的最终结果；WAITING trace 由 executeCore 统一记录。
      if (result?.suspend) return result;
      await aiWorkflowRunService.createStepRun({
        runId: params.runId,
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        handlerKey: node.handlerKey ?? null,
        seq: params.stepSeq,
        status: 'SUCCESS',
        attemptNo: attemptNo,
        iterationNo: params.iterationNo ?? null,
        iterationKey: params.iterationKey ?? null,
        parentStepId: params.parentStepId ?? null,
        inputSummary: truncate(`${node.nodeType}:${node.nodeKey} ${safeJson(inputTrace)}`, TRACE_SUMMARY_LIMIT),
        outputSummary: truncate(safeJson(result?.output), TRACE_SUMMARY_LIMIT),
        inputJson: safeJson(inputTrace),
        outputJson: safeJson(result?.output),
        ...traceFlags(node, result?.output, params.shadowMode),
        ...promptTraceFields(ctx.promptUsage),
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
        attemptNo: attemptNo,
        iterationNo: params.iterationNo ?? null,
        iterationKey: params.iterationKey ?? null,
        parentStepId: params.parentStepId ?? null,
        inputSummary: truncate(`${node.nodeType}:${node.nodeKey} ${safeJson(inputTrace)}`, TRACE_SUMMARY_LIMIT),
        outputSummary: truncate(`[${workflowError.code}] ${workflowError.errorCode}`, TRACE_SUMMARY_LIMIT),
        inputJson: safeJson(inputTrace),
        outputJson: null,
        errorMessage: truncate(`[${workflowError.code}] ${workflowError.errorCode}: ${workflowError.message}`, 2000),
        errorCodeName: workflowError.errorCode,
        ...traceFlags(node, null, params.shadowMode),
        ...promptTraceFields(ctx.promptUsage),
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
        || workflowError.errorCode === ENGINE_ERRORS.LLM_PROVIDER_ERROR.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.MAX_COST_YUAN_EXCEEDED.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.UNKNOWN_NODE_TYPE.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.MISSING_HANDLER.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.INVALID_DEFINITION.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.OUTPUT_CONTRACT_INVALID.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.PLACEHOLDER_REMAINS.errorCode
        // C-B3 变量契约错误：重试不会让缺失的变量出现，直接终止
        || workflowError.errorCode === ENGINE_ERRORS.VAR_MISSING.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.VAR_REDEFINED.errorCode
        || workflowError.errorCode === ENGINE_ERRORS.BRANCH_INPUT_MISSING.errorCode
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
  /** C-D1：PARTIAL 的降级说明（按节点列出 errorCode 与生效策略） */
  notes?: string[];
  /** C-D5：影子拦截节点数 */
  shadowBlocked?: number;
}

async function finishOutcome(params: FinishParams): Promise<WorkflowRunOutcome> {
  const durationMs = Date.now() - params.runStartedAt;
  // PARTIAL 不算失败：它表示「有节点降级但流程走完了」，不能触发 legacy 回落
  const failed = params.status === 'FAILED' || params.status === 'CANCELLED';
  // 配额类失败不回落：legacy 再跑一轮等于双倍付费。
  // 预检不足与跑一半超限分开标记，审计时能区分「0 消耗没启动」与「花钱后才停」。
  const quotaBlocked: 'quota_exceeded' | 'quota_preflight' | null = failed && params.error
    && QUOTA_BLOCKED_ERROR_CODES.has(params.error.errorCode)
    // 日级闸门也是「一次调用都没发」，与单 run 预检同归 quota_preflight；
    // 具体错误码（QUOTA_DAILY_EXCEEDED / QUOTA_PREFLIGHT_EXCEEDED）落在 run.error_message 前缀里：
    // run.error_code 列是所有引擎错误共用的粗粒度数值码（2001），不能承载细分码。
    ? (params.error.errorCode === ENGINE_ERRORS.QUOTA_PREFLIGHT_EXCEEDED.errorCode
      || params.error.errorCode === ENGINE_ERRORS.QUOTA_DAILY_EXCEEDED.errorCode
      ? 'quota_preflight'
      : 'quota_exceeded')
    : null;
  const fallbackRequired = params.status !== 'CANCELLED'
    && failed
    && params.config.fallbackPolicy === 'legacy_on_error'
    && !quotaBlocked;
  const noteText = params.notes && params.notes.length ? params.notes.join(' | ') : null;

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
    // 细分错误码单独承载（run.error_code 数值口径不变），后端批次视图/前端归类都读它
    errorCodeName: params.error ? params.error.errorCode : null,
    errorMessage: params.error
      ? `[${params.error.code}] ${params.error.errorCode}: ${params.error.message}`
      : (noteText ? truncate(noteText, 2000) : null),
    // 真正回落旧路径由 B5 rollout 承担；引擎只负责标记「需要回落」，不虚报 fallback_used
    fallbackUsed: false,
  });

  if (params.error) {
    logger.warn(`[ai-workflow] run 结束: runNo=${params.runNo}, status=${params.status}, code=${params.error.code}, msg=${params.error.message}`);
  } else if (params.status === 'PARTIAL') {
    logger.warn(`[ai-workflow] run 结束: runNo=${params.runNo}, status=PARTIAL, notes=${noteText ?? ''}`);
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
    errorCodeName: params.error ? params.error.errorCode : null,
    errorMessage: params.error
      ? `[${params.error.code}] ${params.error.errorCode}: ${params.error.message}`
      : (noteText ? truncate(noteText, 500) : null),
    output: params.output,
    batchOutput: (params.error as any)?.batchOutput ?? undefined,
    fallbackRequired,
    fallbackBlocked: quotaBlocked,
    cycleDetected: params.cycleDetected,
    partial: params.status === 'PARTIAL',
    shadowBlocked: params.shadowBlocked ?? 0,
    llmAttempts: params.counters.llmAttempts,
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
  /** C-D3 幂等键：同 (workflow_id, idem_key) 只建一条 run，后续触发直接返回既有 run */
  idemKey?: string | null;
  /** C-D5 影子执行：writeEffect 节点只 propose，不写库 */
  shadowMode?: boolean;
  /**
   * 调用方按本次真实 N 预估的 LLM 调用次数（预检用）。
   * 传了就以它为准；不传则由引擎按图静态推算，推算不出则跳过预检。
   */
  expectedLlmCalls?: number | null;
  /** 父 run id：子工作流调用时写入，供跨层等待的父子续跑与追溯使用 */
  parentRunId?: number | null;
  /** 父 run 中发起调用的 workflow 节点 key */
  parentNodeKey?: string | null;
  /** 外部取消信号（例如聊天客户端断开） */
  signal?: AbortSignal;
}

/** 幂等命中：返回既有 run 的最小结果（不重跑、不新增写库） */
async function replayRunOutcome(runId: number): Promise<WorkflowRunOutcome> {
  const run = await aiWorkflowRunService.getRunById(runId);
  if (!run) {
    throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `幂等键指向的执行记录不存在: runId=${runId}`);
  }
  return {
    runId: Number(run.id),
    runNo: run.runNo,
    workflowId: Number(run.workflowId),
    versionId: Number(run.versionId),
    status: run.status as RunStatus,
    totalSteps: Number(run.totalSteps ?? 0),
    llmCalls: Number(run.llmCalls ?? 0),
    toolCalls: Number(run.toolCalls ?? 0),
    promptTokens: Number(run.promptTokens ?? 0),
    completionTokens: Number(run.completionTokens ?? 0),
    costYuan: Number(run.costYuan ?? 0),
    durationMs: Number(run.durationMs ?? 0),
    errorCode: run.errorCode == null ? null : Number(run.errorCode),
    errorCodeName: run.errorCodeName ?? null,
    errorMessage: run.errorMessage ?? null,
    output: null,
    fallbackRequired: false,
    fallbackBlocked: null,
    cycleDetected: false,
    idempotentReplay: true,
  };
}

/**
 * 手动/接口触发一次工作流执行
 * 顺序：读配置 → 加载定义（含类型校验）→ 幂等预留 → 建 run → 执行
 */
export async function runWorkflow(options: RunWorkflowOptions): Promise<WorkflowRunOutcome> {
  const config = await loadEngineConfig();
  const loaded = await loadWorkflowByKey(options.workflowKey, options.versionId);
  assertHandlers(loaded.definition);

  const idemKey = String(options.idemKey ?? '').trim().slice(0, 128) || null;

  // C-D3：先占键再建 run。占不到说明已有同键 run（或另一请求正在建），直接复用/报进行中
  if (idemKey) {
    const reservation = await aiWorkflowRunService.reserveIdempotency(loaded.workflowId, idemKey);
    if (!reservation.acquired) {
      if (reservation.runId === null) {
        throw WorkflowError.from(
          ENGINE_ERRORS.IDEMPOTENCY_IN_PROGRESS,
          `幂等键 ${idemKey} 的 run 正在建立，请稍后重试`,
        );
      }
      return replayRunOutcome(reservation.runId);
    }
  }

  let created: { runId: number; runNo: string };
  try {
    created = await aiWorkflowRunService.createRun({
      workflowId: loaded.workflowId,
      versionId: loaded.versionId,
      triggerType: options.triggerType || 'MANUAL',
      userId: options.userId,
      bizKey: options.bizKey ?? null,
      shadowMode: options.shadowMode,
      parentRunId: options.parentRunId ?? null,
      parentNodeKey: options.parentNodeKey ?? null,
    });
  } catch (error) {
    if (idemKey) await aiWorkflowRunService.releaseIdempotency(loaded.workflowId, idemKey);
    throw error;
  }

  if (idemKey) await aiWorkflowRunService.bindIdempotencyRun(loaded.workflowId, idemKey, created.runId);

  return executeCore({
    loaded,
    runId: created.runId,
    runNo: created.runNo,
    userId: options.userId,
    bizKey: options.bizKey ?? null,
    input: options.input && typeof options.input === 'object' ? options.input : {},
    config,
    resumeOutputs: {},
    isResume: false,
    shadowMode: Boolean(options.shadowMode),
    expectedLlmCalls: options.expectedLlmCalls ?? null,
    signal: options.signal,
  });
}

/** 定义期前置校验：handler 未注册在发布前就拒绝，不等到运行时 */
function assertHandlers(definition: WorkflowDefinition): void {
  for (const node of definition.nodes) {
    if (node.nodeType === 'rule') {
      const handlerKey = String(node.handlerKey ?? '');
      if (node.writeEffect === true) {
        // 写节点：只认写注册表；命中 rule 注册表说明跨表重名，直接拒绝避免语义歧义
        if (!getWriteHandler(handlerKey)) {
          throw WorkflowError.from(
            ENGINE_ERRORS.MISSING_HANDLER,
            `写节点 handler 未注册: ${node.nodeKey} / ${handlerKey}（writeEffect=true 只允许引用写注册表）`,
          );
        }
        if (getRuleHandler(handlerKey)) {
          throw WorkflowError.from(
            ENGINE_ERRORS.INVALID_DEFINITION,
            `写节点 ${node.nodeKey} 的 handlerKey ${handlerKey} 与 rule 注册表重名：写节点不允许复用纯逻辑 handler`,
          );
        }
        continue;
      }
      // 反向保护：写 handler 不能被当作普通 rule 节点使用（否则影子模式不会拦）
      if (getWriteHandler(handlerKey)) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          `节点 ${node.nodeKey} 引用了写 handler ${handlerKey} 但未声明 writeEffect=true：写节点必须显式声明`,
        );
      }
      if (!getRuleHandler(handlerKey)) {
        throw WorkflowError.from(ENGINE_ERRORS.MISSING_HANDLER, `rule handler 未注册: ${node.nodeKey} / ${node.handlerKey}`);
      }
    }
    if (node.nodeType === 'tool') {
      const hasDynamicKey = Boolean(String((node.config as any)?.toolKeyFrom ?? '').trim());
      if (!String(node.handlerKey ?? '').trim() && !hasDynamicKey) {
        throw WorkflowError.from(ENGINE_ERRORS.MISSING_HANDLER, `tool 节点缺少 handler_key 或 toolKeyFrom: ${node.nodeKey}`);
      }
    }
    // C-F：approval 的确认人范围 / llm 的资产引用在加载期再校验一次（防止历史脏定义直接跑）
    assertNodeSemantics(node);
  }
}

/** 允许续跑的终态（C-D4）：INTERRUPTED / FAILED / WAITING_APPROVAL */
export const RESUMABLE_RUN_STATUSES = ['INTERRUPTED', 'FAILED', 'WAITING_APPROVAL'] as const;

/**
 * 续跑：从第一个未完成节点继续，已 SUCCESS 节点不重跑
 * C-B4：先恢复 ai_workflow_run_vars 再跑；C-D5：沿用原 run 的 shadow_mode。
 */
export async function resumeWorkflowRun(runId: number): Promise<WorkflowRunOutcome> {
  const run = await aiWorkflowRunService.getRunById(runId);
  if (!run) {
    throw WorkflowError.from(ENGINE_ERRORS.NOT_FOUND, `执行记录不存在: runId=${runId}`);
  }
  if (!(RESUMABLE_RUN_STATUSES as readonly string[]).includes(String(run.status))) {
    throw WorkflowError.from(
      ENGINE_ERRORS.NODE_FAILED,
      `仅 ${RESUMABLE_RUN_STATUSES.join(' / ')} 的执行可续跑，当前状态 ${run.status}`,
    );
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
    shadowMode: Boolean(run.shadowMode),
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

/** 定义期 handler 校验（供试运行 validate-only / 节点单测复用） */
export function assertWorkflowHandlers(definition: WorkflowDefinition): void {
  assertHandlers(definition);
}

/**
 * 用「调用方给定的定义」执行一次（编辑器草稿试运行专用）。
 *
 * 与 runWorkflow 的差异：
 *   1) 不读 ai_workflow_versions，直接用传入定义（可来自未保存的编辑器草稿）；
 *   2) run 行标记 run_scene='TRIAL'，与正式执行区分；
 *   3) 业务写节点由调用方以 shadowMode=true 强制 propose，试运行绝不写业务表。
 */
export async function runWorkflowWithDefinition(options: {
  workflowId: number;
  workflowKey: string;
  versionId: number;
  definition: WorkflowDefinition;
  userId: number;
  input?: Record<string, any>;
  bizKey?: string | null;
  shadowMode?: boolean;
  /** 调用方按「本次真实 N × K」算出的预期调用数；试运行用它替代静态保守上界，
   *  避免「定义里没有模式线索」的链路被 8+1 的保守估值误拦 */
  expectedLlmCalls?: number | null;
}): Promise<WorkflowRunOutcome> {
  const config = await loadEngineConfig();
  assertHandlers(options.definition);

  const created = await aiWorkflowRunService.createRun({
    workflowId: options.workflowId,
    versionId: options.versionId,
    triggerType: 'MANUAL',
    userId: options.userId,
    bizKey: options.bizKey ?? null,
    shadowMode: Boolean(options.shadowMode),
    runScene: 'TRIAL',
  });

  return executeCore({
    loaded: {
      workflowId: options.workflowId,
      workflowKey: options.workflowKey,
      versionId: options.versionId,
      definition: options.definition,
    },
    runId: created.runId,
    runNo: created.runNo,
    userId: options.userId,
    bizKey: options.bizKey ?? null,
    input: options.input && typeof options.input === 'object' ? options.input : {},
    config,
    resumeOutputs: {},
    isResume: false,
    shadowMode: Boolean(options.shadowMode),
    expectedLlmCalls: options.expectedLlmCalls ?? null,
  });
}

export interface SingleNodeTestOptions {
  /** validate_only=不调模型；live=真调模型 */
  mode: 'validate_only' | 'live';
  node: WorkflowNodeDef;
  /** branch 选边用；目标节点由调用方补成 stub 后传入 */
  edges?: WorkflowEdgeDef[];
  input?: Record<string, any>;
  vars?: Record<string, any>;
  prevOutput?: any;
  iteration?: { item?: any; index?: number; key?: string };
  userId: number;
  workflowKey?: string;
}

export interface SingleNodeTestResult {
  mode: 'validate_only' | 'live';
  /** 是否真的进入 handler（validate_only 的 llm 节点为 false） */
  executed: boolean;
  /** validate_only 下 llm 节点被跳过 */
  llmSkipped: boolean;
  output: any;
  metrics: Required<NodeMetrics>;
  durationMs: number;
  resolvedInputs: Record<string, any>;
  warnings: string[];
}

const EMPTY_TEST_METRICS: Required<NodeMetrics> = {
  llmCalls: 0,
  toolCalls: 0,
  promptTokens: 0,
  completionTokens: 0,
  costYuan: 0,
};

/**
 * 单节点单测：不建 run / step 记录，返回输出与耗时。
 *
 * 安全边界：
 *   - writeEffect 节点一律强制 propose（writeBlockReasons=['node_test']），绝不会写业务表；
 *   - validate_only 下 llm 节点只做静态校验并返回 llmSkipped=true，不发模型请求；
 *   - approval 节点依赖 run 闸门，单测无法提供，直接拒绝。
 */
export async function runSingleNodeForTest(options: SingleNodeTestOptions): Promise<SingleNodeTestResult> {
  const config = await loadEngineConfig();
  const node = options.node;
  const mode = options.mode === 'live' ? 'live' : 'validate_only';
  const warnings: string[] = [];

  if (node.nodeType === 'approval') {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      `节点 ${node.nodeKey} (approval) 依赖 run 级审批闸门，无法单独测试`,
    );
  }
  assertHandlers({ nodes: [node], edges: options.edges ?? [], schemaVersion: 2, limits: {} } as WorkflowDefinition);

  const input = options.input && typeof options.input === 'object' ? options.input : {};
  const vars = options.vars && typeof options.vars === 'object' ? options.vars : {};
  const iteration = options.iteration ?? {};
  // 先解析 inputs：缺变量属于定义/入参问题，两种模式都应直接报错
  const resolvedInputs = resolveNodeInputs(node, { vars, input, iteration });

  // live 单测会真实花钱，与正式 run 走同一日级闸门；validate_only 不查库
  if (mode === 'live') {
    const modeId = Number((node.config as any)?.modeId ?? 0) || null;
    const expected = node.nodeType === 'llm' ? (await resolveModeLlmCallFactor(modeId)).factor : 0;
    const daily = await preflightDailyQuota({ expectedLlmCalls: expected });
    if (daily.exceeded) {
      throw WorkflowError.from(
        ENGINE_ERRORS.QUOTA_DAILY_EXCEEDED,
        `日级配额触顶（${daily.reason}）：${daily.detail}；节点单测已拒绝，本次 LLM 调用 0 次`,
      );
    }
  }

  if (mode === 'validate_only' && node.nodeType === 'llm') {
    const modeId = Number((node.config as any)?.modeId ?? 0) || null;
    const factor = await resolveModeLlmCallFactor(modeId);
    warnings.push(`validate_only 模式未调用模型；按当前模式配置预计 ${factor.factor} 次真实调用（${factor.source}: ${factor.detail}）`);
    return {
      mode,
      executed: false,
      llmSkipped: true,
      output: null,
      metrics: { ...EMPTY_TEST_METRICS },
      durationMs: 0,
      resolvedInputs,
      warnings,
    };
  }

  const timeoutMs = Math.max(1, Math.min(
    node.timeoutMs !== null && node.timeoutMs !== undefined ? Number(node.timeoutMs) : config.nodeTimeoutMs,
    config.nodeTimeoutMs,
  ));
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const ctx: NodeContext = {
    // 单测不落库，run/version 用 0 占位；handler 里涉及 run 写库的部分由写守卫短路
    runId: 0,
    workflowId: 0,
    versionId: 0,
    workflowKey: String(options.workflowKey ?? 'node_test'),
    userId: options.userId,
    bizKey: null,
    input,
    prevOutput: options.prevOutput ?? null,
    outputs: {},
    attemptNo: 1,
    signal: controller.signal,
    outgoingEdges: options.edges ?? [],
    vars,
    iteration,
    shadowMode: node.writeEffect === true,
    writeGuarded: node.writeEffect === true,
    writeBlockReasons: node.writeEffect === true ? ['node_test'] : [],
    resolvedInputs,
  };

  const startMs = Date.now();
  try {
    const result = await Promise.race([
      dispatchNode(node, ctx),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => {
          reject(WorkflowError.from(ENGINE_ERRORS.NODE_TIMEOUT, `节点超时（${timeoutMs}ms）: ${node.nodeKey}`));
        }, { once: true });
      }),
    ]);
    const durationMs = Date.now() - startMs;
    if (node.writeEffect === true) {
      warnings.push('写节点在单测中只产 propose，不会写业务表');
    }
    return {
      mode,
      executed: true,
      llmSkipped: false,
      output: result?.output ?? null,
      metrics: {
        llmCalls: Number(result?.metrics?.llmCalls ?? 0),
        toolCalls: Number(result?.metrics?.toolCalls ?? 0),
        promptTokens: Number(result?.metrics?.promptTokens ?? 0),
        completionTokens: Number(result?.metrics?.completionTokens ?? 0),
        costYuan: Number(result?.metrics?.costYuan ?? 0),
      },
      durationMs,
      resolvedInputs,
      warnings,
    };
  } catch (error: any) {
    if (timedOut) {
      throw WorkflowError.from(ENGINE_ERRORS.NODE_TIMEOUT, `节点超时（${timeoutMs}ms）: ${node.nodeKey}`);
    }
    throw normalizeError(error);
  } finally {
    clearTimeout(timer);
  }
}
