import { aiWorkflowApprovalService } from '../../../services/aiWorkflowApproval.service.js';
import { aiWorkflowRunService } from '../../../services/aiWorkflowRun.service.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeExecutionResult,
  type NodeHandler,
  type WorkflowNodeDef,
} from '../types.js';

/**
 * 子工作流调用节点（workflow）
 *
 * 边界：
 *   1) 只允许调用已发布工作流（runWorkflow 内部强校验 PUBLISHED）；
 *   2) 调用链最大深度 3，且不允许同一 key 在链上重复（防环）；
 *   3) 子工作流挂起在人工确认时，父 run 也挂起（suspend），等确认后逐级续跑——
 *      不再像一期那样直接判失败；
 *   4) 子 run 的调用量/成本汇总进父节点 metrics，避免绕过父流程配额；
 *   5) resume 时按 (parent_run_id, parent_node_key) 复用已发起的子 run，不重复建 run / 重复扣费。
 */

/** 调用链元信息藏在 input 的保留键里，随 run input 一起持久化，resume 不丢 */
export const WORKFLOW_META_KEY = '__workflowMeta';
const MAX_SUBWORKFLOW_DEPTH = 3;

/** 子 run 已到终态但未成功：父流程必须失败，不能继续往下走 */
const CHILD_TERMINAL_FAILURES = new Set(['FAILED', 'INTERRUPTED', 'CANCELLED']);

function readPath(root: any, path: string): any {
  const segments = String(path ?? '').split('.').map((item) => item.trim()).filter(Boolean);
  let cursor = root;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

/** 解析配置里的路径表达式：vars.x / input.x / prevOutput.x */
function resolvePathExpr(expr: string, ctx: NodeContext): any {
  const text = String(expr ?? '').trim();
  if (text.startsWith('vars.')) return readPath(ctx.vars ?? {}, text.slice(5));
  if (text.startsWith('input.')) return readPath(ctx.input ?? {}, text.slice(6));
  if (text.startsWith('prevOutput.')) return readPath(ctx.prevOutput ?? {}, text.slice(11));
  return undefined;
}

/** input 映射：字面量原样保留，{ path: 'xxx' } 走变量取值 */
function resolveInputMapping(raw: unknown, ctx: NodeContext): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(raw as Record<string, any>)) {
    if (value && typeof value === 'object' && typeof (value as any).path === 'string') {
      out[key] = resolvePathExpr(String((value as any).path), ctx);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** 子 run 成功后的输出包装：output 取子 run 的 end 节点输出 */
async function buildCompletedResult(childRunId: number): Promise<NodeExecutionResult> {
  const [child, output] = await Promise.all([
    aiWorkflowRunService.getRunById(childRunId),
    aiWorkflowRunService.getRunFinalOutput(childRunId),
  ]);
  const status = String(child?.status ?? 'SUCCESS');
  return {
    output: {
      runId: childRunId,
      runNo: child?.runNo ?? null,
      status,
      partial: status === 'PARTIAL',
      output,
    },
    metrics: child
      ? {
        llmCalls: Number(child.llmCalls ?? 0),
        toolCalls: Number(child.toolCalls ?? 0),
        promptTokens: Number(child.promptTokens ?? 0),
        completionTokens: Number(child.completionTokens ?? 0),
        costYuan: Number(child.costYuan ?? 0),
      }
      : undefined,
  };
}

export const workflowNodeHandler: NodeHandler = async (
  node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> => {
  const config = (node.config ?? {}) as Record<string, any>;
  const staticKey = String(config.workflowKey ?? '').trim();
  const keyFrom = String(config.workflowKeyFrom ?? '').trim();
  const workflowKey = staticKey || String(resolvePathExpr(keyFrom, ctx) ?? '').trim();
  if (!workflowKey) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_INPUT,
      `workflow 节点 ${node.nodeKey} 未能解析出目标工作流（workflowKey=${staticKey || '-'} / workflowKeyFrom=${keyFrom || '-'}）`,
    );
  }

  const meta = (ctx.input?.[WORKFLOW_META_KEY] ?? {}) as Record<string, any>;
  const callStack = Array.isArray(meta.callStack) ? meta.callStack.map((item: any) => String(item)) : [];
  const depth = Math.max(0, Number(meta.depth ?? 0) || 0);
  if (callStack.includes(workflowKey)) {
    throw WorkflowError.from(
      ENGINE_ERRORS.SUBWORKFLOW_CYCLE,
      `子工作流调用成环: ${[...callStack, workflowKey].join(' -> ')}`,
    );
  }
  if (depth >= MAX_SUBWORKFLOW_DEPTH) {
    throw WorkflowError.from(
      ENGINE_ERRORS.SUBWORKFLOW_DEPTH_EXCEEDED,
      `子工作流调用深度超过 ${MAX_SUBWORKFLOW_DEPTH}: ${[...callStack, workflowKey].join(' -> ')}`,
    );
  }

  // 节点单测（runId=0）没有父 run，不做父子复用
  const parentRunId = Number(ctx.runId) > 0 ? Number(ctx.runId) : null;

  /**
   * resume 复用：父 run 重新执行到本节点时，先看这个节点之前是否已经发起过子 run。
   * 已完成 → 直接取子 run 输出（不重跑）；仍挂起 → 继续 suspend；失败 → 父流程失败。
   */
  if (parentRunId) {
    const existing = await aiWorkflowRunService.findChildRun(parentRunId, node.nodeKey);
    if (existing) {
      const childRunId = Number(existing.id);
      const status = String(existing.status);
      if (status === 'SUCCESS' || status === 'PARTIAL') {
        return buildCompletedResult(childRunId);
      }
      if (status === 'WAITING_APPROVAL') {
        const approval = await aiWorkflowApprovalService.findLatestByRun(childRunId);
        return {
          output: { runId: childRunId, runNo: existing.runNo, status },
          suspend: { childRunId, approvalId: approval ? Number(approval.id) : null },
        };
      }
      if (CHILD_TERMINAL_FAILURES.has(status)) {
        throw WorkflowError.from(
          ENGINE_ERRORS.NODE_FAILED,
          `子工作流 ${workflowKey} 未成功（runId=${childRunId}，status=${status}），父流程终止`,
        );
      }
      // PENDING / RUNNING：上一进程还没收尾，此时直接新建会重复扣费，明确报错交给运维处理
      throw WorkflowError.from(
        ENGINE_ERRORS.NODE_FAILED,
        `子工作流 ${workflowKey} 仍处于 ${status}（runId=${childRunId}），请先续跑该子 run 再重试父流程`,
      );
    }
  }

  const childInput: Record<string, any> = config.passThrough === true ? { ...(ctx.input ?? {}) } : {};
  Object.assign(childInput, resolveInputMapping(config.input, ctx));
  childInput[WORKFLOW_META_KEY] = { depth: depth + 1, callStack: [...callStack, workflowKey] };

  // 动态 import 避免 engine -> handler -> engine 的静态循环依赖
  const { runWorkflow } = await import('../engine.js');
  const outcome = await runWorkflow({
    workflowKey,
    userId: ctx.userId,
    input: childInput,
    bizKey: ctx.bizKey ?? null,
    triggerType: 'API',
    versionId: config.versionId != null && Number(config.versionId) > 0 ? Number(config.versionId) : undefined,
    shadowMode: config.shadowMode === true,
    parentRunId,
    parentNodeKey: parentRunId ? node.nodeKey : null,
    signal: ctx.signal,
  });

  if (outcome.status === 'WAITING_APPROVAL') {
    // 跨层等待：把子 run 交给引擎，父 run 也挂成 WAITING_APPROVAL
    const approval = await aiWorkflowApprovalService.findLatestByRun(Number(outcome.runId));
    return {
      output: { runId: outcome.runId, runNo: outcome.runNo, status: outcome.status },
      suspend: { childRunId: Number(outcome.runId), approvalId: approval ? Number(approval.id) : null },
    };
  }
  if (outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') {
    throw WorkflowError.from(
      ENGINE_ERRORS.NODE_FAILED,
      `子工作流 ${workflowKey} 执行失败（runId=${outcome.runId}，status=${outcome.status}）：${outcome.errorMessage || outcome.errorCodeName || '未知错误'}`,
    );
  }

  return {
    output: {
      runId: outcome.runId,
      runNo: outcome.runNo,
      status: outcome.status,
      partial: outcome.partial === true,
      output: outcome.output,
    },
    metrics: {
      llmCalls: outcome.llmCalls,
      toolCalls: outcome.toolCalls,
      promptTokens: outcome.promptTokens,
      completionTokens: outcome.completionTokens,
      costYuan: outcome.costYuan,
    },
  };
};
