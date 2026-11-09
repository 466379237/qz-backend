import { aiWorkflowApprovalService, type AiWorkflowApprovalRow } from '../../services/aiWorkflowApproval.service.js';
import { normalizeApprovalConfig } from './definition.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type WorkflowNodeDef,
} from './types.js';

/**
 * approval 节点的执行闸门（C-F）
 *
 * 与普通 handler 的区别：它不产出业务数据，只决定「run 现在继续、等待、还是失败」。
 * 因此由引擎主循环直接调用（不走 executeNodeWithRetry），避免重试把「等待」误判为失败。
 *
 * 状态来源完全以 ai_workflow_approvals 为准，保证：
 *   - 首次进入：落一条 PENDING 待办 → 引擎把 run 挂成 WAITING_APPROVAL；
 *   - 批准后 resume：读到 APPROVED → 记一条 SUCCESS trace 后继续，已成功节点不重跑；
 *   - 拒绝后 resume：读到 REJECTED → 抛 APPROVAL_REJECTED，run 以明确错误码结束；
 *   - 超时：惰性物化成 EXPIRED，按 onTimeout 决定继续还是失败。
 */
export type ApprovalGateResult =
  | { kind: 'pending'; approval: AiWorkflowApprovalRow }
  | { kind: 'approved'; approval: AiWorkflowApprovalRow }
  | { kind: 'continued'; approval: AiWorkflowApprovalRow }
  | { kind: 'rejected'; approval: AiWorkflowApprovalRow }
  | { kind: 'timeout'; approval: AiWorkflowApprovalRow };

function readPath(source: any, path: string): any {
  const segments = path.split('.');
  let cursor = source;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…(truncated)`;
}

/** 解析 summarySource：upstream / would_write / vars.x / input.x / resolved.x */
function resolveSummarySource(source: string, ctx: NodeContext): any {
  if (source === 'upstream') return ctx.prevOutput;
  if (source === 'would_write') {
    const prev: any = ctx.prevOutput;
    if (prev && typeof prev === 'object') {
      if (prev.wouldWrite !== undefined) return prev.wouldWrite;
      if (prev.would_write !== undefined) return prev.would_write;
      if (prev.shadowBlocked === true) return prev;
    }
    return prev;
  }
  const [scope, ...rest] = source.split('.');
  const path = rest.join('.');
  if (scope === 'vars') return readPath(ctx.vars ?? {}, path);
  if (scope === 'input') return readPath(ctx.input ?? {}, path);
  if (scope === 'resolved') return readPath(ctx.resolvedInputs ?? {}, path);
  return undefined;
}

function buildSummary(node: WorkflowNodeDef, ctx: NodeContext, source: string): { json: string | null; preview: string | null } {
  const value = resolveSummarySource(source, ctx);
  if (value === undefined) {
    return {
      json: JSON.stringify({ source, value: null, note: '上游没有可展示的摘要' }),
      preview: `[${source}] 无可展示内容`,
    };
  }
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (!text) text = '""';
  return {
    json: truncate(JSON.stringify({ source, nodeKey: node.nodeKey, value }), 8000),
    preview: truncate(text, 500),
  };
}

/**
 * 进入 approval 节点：首次创建待办，之后按待办状态给出结论。
 * 注意：这里只做读取/落待办，不写 step trace；trace 由引擎统一按结论写。
 */
export async function prepareApprovalGate(node: WorkflowNodeDef, ctx: NodeContext): Promise<ApprovalGateResult> {
  const config = normalizeApprovalConfig(node);
  const existed = await aiWorkflowApprovalService.findByRunNode(ctx.runId, node.nodeKey);

  if (!existed) {
    const summary = buildSummary(node, ctx, config.summarySource);
    const created = await aiWorkflowApprovalService.createPending({
      runId: ctx.runId,
      workflowId: ctx.workflowId,
      workflowKey: ctx.workflowKey,
      versionId: ctx.versionId,
      nodeKey: node.nodeKey,
      requestedBy: Number(ctx.userId),
      approverUserIds: config.approverUserIds,
      approverRoles: config.approverRoles,
      promptText: config.prompt,
      summaryJson: summary.json,
      summaryPreview: summary.preview,
      timeoutSeconds: config.timeoutSeconds,
      onTimeout: config.onTimeout,
      allowSelfApprove: config.allowSelfApprove,
    });
    return { kind: 'pending', approval: created };
  }

  const current = (await aiWorkflowApprovalService.materializeExpiry(existed.id)) ?? existed;
  switch (current.status) {
    case 'APPROVED':
      return { kind: 'approved', approval: current };
    case 'REJECTED':
      return { kind: 'rejected', approval: current };
    case 'EXPIRED':
      // 超时策略：continue 视同放行；reject 由引擎按 APPROVAL_TIMEOUT 结束
      return current.onTimeout === 'continue'
        ? { kind: 'continued', approval: current }
        : { kind: 'timeout', approval: current };
    default:
      return { kind: 'pending', approval: current };
  }
}

/** 批准/超时继续时写入 trace 与下游可见的输出（不改变业务数据流，只是一个结论记录） */
export function buildApprovalOutput(result: ApprovalGateResult, nodeKey: string): Record<string, any> {
  const approval = result.approval;
  const decision = result.kind === 'approved'
    ? 'APPROVED'
    : result.kind === 'continued'
      ? 'TIMEOUT_CONTINUE'
      : String(approval.status);
  return {
    approvalId: approval.id,
    nodeKey,
    decision,
    decidedBy: approval.decidedBy,
    decidedAt: approval.decidedAt,
    comment: approval.decisionComment,
    timeoutSeconds: approval.timeoutSeconds,
    onTimeout: approval.onTimeout,
    allowSelfApprove: approval.allowSelfApprove,
  };
}

/** 拒绝 / 超时拒绝时抛出引擎错误（run 以 FAILED + 明确 errorCode 结束） */
export function throwApprovalFailure(result: ApprovalGateResult, nodeKey: string): never {
  const approval = result.approval;
  if (result.kind === 'rejected') {
    throw WorkflowError.from(
      ENGINE_ERRORS.APPROVAL_REJECTED,
      `人工确认被拒绝（node=${nodeKey} approvalId=${approval.id} decidedBy=${approval.decidedBy ?? '-'}）` +
        (approval.decisionComment ? `：${approval.decisionComment}` : ''),
    );
  }
  throw WorkflowError.from(
    ENGINE_ERRORS.APPROVAL_TIMEOUT,
    `人工确认超时（node=${nodeKey} approvalId=${approval.id} timeout=${approval.timeoutSeconds}s onTimeout=${approval.onTimeout}）`,
  );
}
