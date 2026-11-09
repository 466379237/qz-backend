import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiWorkflowApprovals, aiWorkflowRuns } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { ENGINE_ERRORS, WorkflowError } from '../modules/ai-workflow/types.js';

/**
 * 人工确认待办（C-F approval）
 *
 * 权限口径（写在代码里，避免「谁能批」靠口头约定）：
 *   1) 先判「发起人不能自批」：actor.id === requestedBy 一律拒绝（SUPER_ADMIN 也不例外）；
 *   2) 再判范围：actor.id ∈ approver_user_ids 或 actor.role ∈ approver_roles；
 *   3) 两者都不满足 → APPROVAL_FORBIDDEN。
 *
 * 幂等口径：
 *   批准/拒绝都走 `UPDATE ... WHERE id=? AND status='PENDING'` 条件更新，
 *   受影响行数 != 1 即视为已被处理（重复提交 / 并发提交都只有一次能生效）。
 */

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
export type ApprovalDecision = 'APPROVE' | 'REJECT';

export interface ApprovalActor {
  id: number;
  role: string;
  username?: string;
}

export interface CreateApprovalInput {
  runId: number;
  workflowId: number;
  workflowKey: string;
  versionId: number;
  nodeKey: string;
  requestedBy: number;
  approverUserIds: number[];
  approverRoles: string[];
  promptText: string | null;
  summaryJson: string | null;
  summaryPreview: string | null;
  timeoutSeconds: number;
  onTimeout: string;
  /** 本人确认语义：仅发起人可确认，且不再走审批人范围校验 */
  allowSelfApprove?: boolean;
}

export interface AiWorkflowApprovalRow {
  id: number;
  uuid: string;
  runId: number;
  workflowId: number;
  workflowKey: string;
  versionId: number;
  nodeKey: string;
  status: string;
  approverUserIds: number[];
  approverRoles: string[];
  requestedBy: number;
  promptText: string | null;
  summaryJson: string | null;
  summaryPreview: string | null;
  timeoutSeconds: number;
  onTimeout: string;
  allowSelfApprove: boolean;
  decisionPayloadJson: string | null;
  expiresAt: Date;
  decidedBy: number | null;
  decidedAt: Date | null;
  decisionComment: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function parseArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function affectedOf(result: any): number {
  return Number(result?.[0]?.affectedRows ?? result?.affectedRows ?? 0);
}

function toRow(raw: any): AiWorkflowApprovalRow {
  return {
    id: Number(raw.id),
    uuid: raw.uuid,
    runId: Number(raw.runId),
    workflowId: Number(raw.workflowId),
    workflowKey: raw.workflowKey,
    versionId: Number(raw.versionId),
    nodeKey: raw.nodeKey,
    status: raw.status,
    approverUserIds: parseArray(raw.approverUserIds).map((item) => Number(item)).filter((item) => item > 0),
    approverRoles: parseArray(raw.approverRoles),
    requestedBy: Number(raw.requestedBy),
    promptText: raw.promptText ?? null,
    summaryJson: raw.summaryJson ?? null,
    summaryPreview: raw.summaryPreview ?? null,
    timeoutSeconds: Number(raw.timeoutSeconds),
    onTimeout: raw.onTimeout,
    allowSelfApprove: raw.allowSelfApprove === true || Number(raw.allowSelfApprove) === 1,
    decisionPayloadJson: raw.decisionPayloadJson ?? null,
    expiresAt: raw.expiresAt,
    decidedBy: raw.decidedBy === null || raw.decidedBy === undefined ? null : Number(raw.decidedBy),
    decidedAt: raw.decidedAt ?? null,
    decisionComment: raw.decisionComment ?? null,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/** 视角：能否由当前人确认（不抛错，供列表展示用） */
function canDecide(row: AiWorkflowApprovalRow, actor: ApprovalActor): { decidable: boolean; reason: string | null } {
  if (row.status !== 'PENDING') return { decidable: false, reason: `NOT_PENDING:${row.status}` };
  // 本人确认：只有发起人自己可以操作，其他人一律不可见为可操作
  if (row.allowSelfApprove) {
    return Number(actor.id) === row.requestedBy
      ? { decidable: true, reason: null }
      : { decidable: false, reason: 'SELF_CONFIRM_ONLY' };
  }
  if (Number(actor.id) === row.requestedBy) return { decidable: false, reason: 'SELF_APPROVAL_FORBIDDEN' };
  const inUsers = row.approverUserIds.includes(Number(actor.id));
  const inRoles = row.approverRoles.includes(String(actor.role));
  if (!inUsers && !inRoles) return { decidable: false, reason: 'NOT_IN_APPROVER_SCOPE' };
  return { decidable: true, reason: null };
}

export const aiWorkflowApprovalService = {
  async findByRunNode(runId: number, nodeKey: string): Promise<AiWorkflowApprovalRow | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(aiWorkflowApprovals)
      .where(and(eq(aiWorkflowApprovals.runId, runId), eq(aiWorkflowApprovals.nodeKey, nodeKey)))
      .limit(1);
    return rows[0] ? toRow(rows[0]) : null;
  },

  /** 取某次 run 最新一条待办（聊天确认场景按 runId 即可定位） */
  async findLatestByRun(runId: number): Promise<AiWorkflowApprovalRow | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(aiWorkflowApprovals)
      .where(eq(aiWorkflowApprovals.runId, Number(runId)))
      .orderBy(desc(aiWorkflowApprovals.id))
      .limit(1);
    return rows[0] ? toRow(rows[0]) : null;
  },

  async createPending(input: CreateApprovalInput): Promise<AiWorkflowApprovalRow> {
    const db = getDb();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + Math.max(1, input.timeoutSeconds) * 1000);
    // expires_at 列是秒级 DATETIME，MySQL 写入时会对毫秒四舍五入；
    // 这里先向下取整，避免「1s 超时」被悄悄延后到 2s，也让到点判定稳定可复现。
    expiresAt.setMilliseconds(0);
    try {
      const inserted = await db.insert(aiWorkflowApprovals).values({
        uuid: generateUuid(),
        runId: input.runId,
        workflowId: input.workflowId,
        workflowKey: input.workflowKey.slice(0, 64),
        versionId: input.versionId,
        nodeKey: input.nodeKey.slice(0, 64),
        status: 'PENDING',
        approverUserIds: JSON.stringify(input.approverUserIds),
        approverRoles: JSON.stringify(input.approverRoles),
        requestedBy: input.requestedBy,
        promptText: input.promptText ? input.promptText.slice(0, 500) : null,
        summaryJson: input.summaryJson,
        summaryPreview: input.summaryPreview ? input.summaryPreview.slice(0, 500) : null,
        timeoutSeconds: input.timeoutSeconds,
        onTimeout: input.onTimeout,
        allowSelfApprove: Boolean(input.allowSelfApprove),
        expiresAt,
      } as any).$returningId();
      const id = Number(inserted[0]?.id);
      const row = await this.getById(id);
      logger.info(
        `[approval] pending run=${input.runId} node=${input.nodeKey} id=${id} users=${input.approverUserIds.join(',')} roles=${input.approverRoles.join(',')} timeout=${input.timeoutSeconds}s/${input.onTimeout}`,
      );
      return row as AiWorkflowApprovalRow;
    } catch (error: any) {
      // 唯一键兜底：并发进入同一节点时只保留一条待办
      if (String(error?.code ?? '').includes('ER_DUP_ENTRY') || String(error?.message ?? '').includes('Duplicate entry')) {
        const existed = await this.findByRunNode(input.runId, input.nodeKey);
        if (existed) return existed;
      }
      throw error;
    }
  },

  async getById(id: number): Promise<AiWorkflowApprovalRow | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(aiWorkflowApprovals)
      .where(eq(aiWorkflowApprovals.id, Number(id)))
      .limit(1);
    return rows[0] ? toRow(rows[0]) : null;
  },

  /**
   * 惰性超时物化：读取/决策/续跑时发现已过 expires_at，就把 PENDING 收敛成 EXPIRED。
   * 条件更新保证并发下只成功一次。
   * 用 <= 而不是 <：expires_at 是到点时刻，且 DATETIME 为秒级精度，
   * 若用 < 则「同一秒内到达」不会被判超时，审批会掠过截止时间。
   */
  async materializeExpiry(id: number): Promise<AiWorkflowApprovalRow | null> {
    const db = getDb();
    await db.update(aiWorkflowApprovals)
      .set({ status: 'EXPIRED', decidedAt: new Date(), updatedAt: new Date() } as any)
      .where(and(
        eq(aiWorkflowApprovals.id, Number(id)),
        eq(aiWorkflowApprovals.status, 'PENDING'),
        lte(aiWorkflowApprovals.expiresAt, new Date()),
      ));
    return this.getById(id);
  },

  /** 批量物化到期待办（列表接口调用，避免依赖后台定时任务） */
  async sweepExpired(limit = 50): Promise<number> {
    const db = getDb();
    const rows = await db
      .select({ id: aiWorkflowApprovals.id })
      .from(aiWorkflowApprovals)
      .where(and(eq(aiWorkflowApprovals.status, 'PENDING'), lte(aiWorkflowApprovals.expiresAt, new Date())))
      .limit(limit);
    if (!rows.length) return 0;
    const ids = rows.map((row) => Number(row.id));
    const result = await db.update(aiWorkflowApprovals)
      .set({ status: 'EXPIRED', decidedAt: new Date(), updatedAt: new Date() } as any)
      .where(and(inArray(aiWorkflowApprovals.id, ids), eq(aiWorkflowApprovals.status, 'PENDING')));
    const affected = affectedOf(result);
    if (affected > 0) logger.info(`[approval] swept ${affected} expired approvals`);
    return affected;
  },

  /**
   * 批准/拒绝：权限 → 超时物化 → 条件更新（幂等）。
   * 调用方拿到返回值后负责触发 resume（拒绝同样要 resume，让 run 以明确状态结束）。
   */
  async decide(
    id: number,
    actor: ApprovalActor,
    decision: ApprovalDecision,
    comment?: string | null,
  ): Promise<AiWorkflowApprovalRow> {
    const db = getDb();
    let row = await this.getById(id);
    if (!row) throw WorkflowError.from(ENGINE_ERRORS.APPROVAL_NOT_FOUND, `待办不存在: ${id}`);

    row = (await this.materializeExpiry(id)) as AiWorkflowApprovalRow;
    if (row.status === 'EXPIRED') {
      throw WorkflowError.from(ENGINE_ERRORS.APPROVAL_EXPIRED, `待办已超时（${row.timeoutSeconds}s，策略 ${row.onTimeout}），不能再人工处理`);
    }
    if (row.status !== 'PENDING') {
      throw WorkflowError.from(
        ENGINE_ERRORS.APPROVAL_ALREADY_DECIDED,
        `待办已被处理（当前 ${row.status}，decidedBy=${row.decidedBy ?? '-'}）`,
      );
    }

    // 本人确认：只允许发起人自己操作，其他人一律拒绝
    if (row.allowSelfApprove) {
      if (Number(actor.id) !== row.requestedBy) {
        throw WorkflowError.from(
          ENGINE_ERRORS.APPROVAL_FORBIDDEN,
          `该确认单仅允许发起人本人操作（requestedBy=${row.requestedBy}）`,
        );
      }
    } else {
      // 发起人不能自批：即使超管也不放行
      if (Number(actor.id) === row.requestedBy) {
        throw WorkflowError.from(
          ENGINE_ERRORS.APPROVAL_FORBIDDEN,
          `发起人不能确认自己触发的执行（requestedBy=${row.requestedBy}）`,
        );
      }
      const inUsers = row.approverUserIds.includes(Number(actor.id));
      const inRoles = row.approverRoles.includes(String(actor.role));
      if (!inUsers && !inRoles) {
        throw WorkflowError.from(
          ENGINE_ERRORS.APPROVAL_FORBIDDEN,
          `不在确认人范围：userId=${actor.id} role=${actor.role}（允许用户 ${row.approverUserIds.join(',') || '-'}；允许角色 ${row.approverRoles.join(',') || '-'}）`,
        );
      }
    }

    const nextStatus: ApprovalStatus = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    const result = await db.update(aiWorkflowApprovals)
      .set({
        status: nextStatus,
        decidedBy: actor.id,
        decidedAt: new Date(),
        decisionComment: comment ? String(comment).slice(0, 500) : null,
        updatedAt: new Date(),
      } as any)
      .where(and(eq(aiWorkflowApprovals.id, Number(id)), eq(aiWorkflowApprovals.status, 'PENDING')));
    if (affectedOf(result) !== 1) {
      const latest = await this.getById(id);
      throw WorkflowError.from(
        ENGINE_ERRORS.APPROVAL_ALREADY_DECIDED,
        `待办已被处理（当前 ${latest?.status ?? 'UNKNOWN'}），本次操作未生效`,
      );
    }

    logger.info(`[approval] ${nextStatus} id=${id} run=${row.runId} node=${row.nodeKey} by=${actor.id}(${actor.role})`);
    return (await this.getById(id)) as AiWorkflowApprovalRow;
  },

  /**
   * 记录用户确认时提交的最终载荷（做T 卡片上改过的价格/数量）
   * 写节点在 resume 后按 runId + nodeKey 读取，优先级高于暂停前的预览值。
   */
  async setDecisionPayload(id: number, payload: unknown): Promise<void> {
    const db = getDb();
    let text: string | null = null;
    try {
      text = payload === undefined || payload === null ? null : JSON.stringify(payload);
    } catch {
      text = null;
    }
    await db.update(aiWorkflowApprovals)
      .set({ decisionPayloadJson: text, updatedAt: new Date() } as any)
      .where(eq(aiWorkflowApprovals.id, Number(id)));
  },

  /** 待办列表（审计查询）：可按 run/状态/流程过滤；附带 run 状态便于定位 */
  async list(params: {
    runId?: number;
    status?: string;
    workflowKey?: string;
    nodeKey?: string;
    page?: number;
    pageSize?: number;
  }, actor: ApprovalActor): Promise<{ items: any[]; total: number; page: number; pageSize: number }> {
    const db = getDb();
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 20));
    const conditions: any[] = [];
    if (params.runId) conditions.push(eq(aiWorkflowApprovals.runId, Number(params.runId)));
    if (params.status) conditions.push(eq(aiWorkflowApprovals.status, String(params.status).trim().toUpperCase()));
    if (params.workflowKey) conditions.push(eq(aiWorkflowApprovals.workflowKey, String(params.workflowKey).trim()));
    if (params.nodeKey) conditions.push(eq(aiWorkflowApprovals.nodeKey, String(params.nodeKey).trim()));
    const where = conditions.length ? and(...conditions) : undefined;

    const rows = await db
      .select()
      .from(aiWorkflowApprovals)
      .where(where as any)
      .orderBy(desc(aiWorkflowApprovals.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [{ total }] = await db
      .select({ total: sql<number>`count(*)` })
      .from(aiWorkflowApprovals)
      .where(where as any);

    const runIds = rows.map((row) => Number(row.runId));
    const runRows = runIds.length
      ? await db
        .select({
          id: aiWorkflowRuns.id,
          runNo: aiWorkflowRuns.runNo,
          status: aiWorkflowRuns.status,
          triggerUserId: aiWorkflowRuns.triggerUserId,
        })
        .from(aiWorkflowRuns)
        .where(inArray(aiWorkflowRuns.id, runIds))
      : [];
    const runMap = new Map(runRows.map((item) => [Number(item.id), item]));

    const items = rows.map((raw) => {
      const row = toRow(raw);
      const run = runMap.get(row.runId);
      const permission = canDecide(row, actor);
      return {
        ...row,
        summaryJson: undefined,
        runStatus: run?.status ?? null,
        runNo: run?.runNo ?? null,
        decidable: permission.decidable,
        undecidableReason: permission.reason,
      };
    });

    return { items, total: Number(total), page, pageSize };
  },

  canDecide,
};
