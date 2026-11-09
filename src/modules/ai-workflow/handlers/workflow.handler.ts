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
 * 边界（一期）：
 *   1) 只允许调用已发布工作流（runWorkflow 内部强校验 PUBLISHED）；
 *   2) 调用链最大深度 3，且不允许同一 key 在链上重复（防环）；
 *   3) 子工作流挂起在人工确认时，父 run 直接失败（不支持跨层等待）；
 *   4) 子 run 的调用量/成本汇总进父节点 metrics，避免绕过父流程配额。
 */

/** 调用链元信息藏在 input 的保留键里，随 run input 一起持久化，resume 不丢 */
export const WORKFLOW_META_KEY = '__workflowMeta';
const MAX_SUBWORKFLOW_DEPTH = 3;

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
  });

  if (outcome.status === 'WAITING_APPROVAL') {
    throw WorkflowError.from(
      ENGINE_ERRORS.SUBWORKFLOW_SUSPENDED,
      `子工作流 ${workflowKey} 挂起在人工确认（runId=${outcome.runId}），一期不支持跨层等待`,
    );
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
