import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiWorkflowRuns, aiWorkflowStepRuns } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import type { RunStatus, StepStatus } from '../modules/ai-workflow/types.js';

/**
 * 工作流执行记录读写（拆解 T14）
 *
 * 设计口径：
 *   1) ai_workflow_runs 只写瘦列，主表零大字段；
 *   2) 列表投影一律不 select input_json / output_json；
 *   3) 大字段只在「按 runId 取已成功节点的 output_json」时读取，供 resume 断点恢复。
 */

export interface CreateRunInput {
  workflowId: number;
  versionId: number;
  triggerType?: 'MANUAL' | 'API' | 'SCHEDULED';
  userId: number;
  bizKey?: string | null;
}

export interface StepRunInput {
  runId: number;
  nodeKey: string;
  nodeType: string;
  handlerKey?: string | null;
  seq: number;
  status: StepStatus;
  attemptNo: number;
  inputSummary?: string | null;
  outputSummary?: string | null;
  inputJson?: string | null;
  outputJson?: string | null;
  errorMessage?: string | null;
  durationMs: number;
  startedAt: Date;
  finishedAt?: Date | null;
}

/** run 主表的可更新瘦列（引擎每步回写一次，便于 kill 后仍能看到进度） */
export interface RunProgressPatch {
  currentNodeKey?: string | null;
  totalSteps?: number;
  llmCalls?: number;
  toolCalls?: number;
  promptTokens?: number;
  completionTokens?: number;
  costYuan?: number;
}

export interface RunFinishPatch extends RunProgressPatch {
  status: RunStatus;
  errorCode?: number | null;
  errorMessage?: string | null;
  fallbackUsed?: boolean;
  durationMs: number;
}

/** 列表瘦投影：不含 input_json / output_json */
export interface StepRunLean {
  id: number;
  nodeKey: string;
  nodeType: string;
  handlerKey: string | null;
  seq: number;
  status: string;
  attemptNo: number;
  inputSummary: string | null;
  outputSummary: string | null;
  durationMs: number;
  startedAt: Date;
  finishedAt: Date | null;
  createdAt: Date;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** WF{workflowId}-{yyyymmddHHmmss}-{4位随机}，长度 ≤ 40 */
function buildRunNo(workflowId: number): string {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
    pad2(now.getHours()),
    pad2(now.getMinutes()),
    pad2(now.getSeconds()),
  ].join('');
  const rand = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
  return `WF${workflowId}-${stamp}-${rand}`.slice(0, 40);
}

function toDecimalString(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return value.toFixed(6);
}

export class AiWorkflowRunService {
  /** 建 run（状态 PENDING，随后由引擎置 RUNNING，保证状态机有据可查） */
  async createRun(input: CreateRunInput): Promise<{ runId: number; runNo: string }> {
    const db = getDb();
    const runNo = buildRunNo(input.workflowId);
    const result = await db.insert(aiWorkflowRuns).values({
      uuid: generateUuid(),
      workflowId: input.workflowId,
      versionId: input.versionId,
      runNo,
      triggerType: input.triggerType || 'MANUAL',
      triggerUserId: input.userId,
      bizKey: input.bizKey ?? null,
      status: 'PENDING',
      startedAt: new Date(),
    } as any).$returningId();
    const runId = Number(result[0]?.id);
    if (!runId) throw new Error('创建 ai_workflow_runs 失败');
    return { runId, runNo };
  }

  async markRunning(runId: number, currentNodeKey?: string | null): Promise<void> {
    const db = getDb();
    await db.update(aiWorkflowRuns)
      .set({ status: 'RUNNING', currentNodeKey: currentNodeKey ?? null, finishedAt: null } as any)
      .where(eq(aiWorkflowRuns.id, runId));
  }

  /** 每步结束后回写进度（大字段一律不进主表） */
  async updateProgress(runId: number, patch: RunProgressPatch): Promise<void> {
    const db = getDb();
    const values: Record<string, any> = {};
    if (patch.currentNodeKey !== undefined) values.currentNodeKey = patch.currentNodeKey;
    if (patch.totalSteps !== undefined) values.totalSteps = patch.totalSteps;
    if (patch.llmCalls !== undefined) values.llmCalls = patch.llmCalls;
    if (patch.toolCalls !== undefined) values.toolCalls = patch.toolCalls;
    if (patch.promptTokens !== undefined) values.promptTokens = patch.promptTokens;
    if (patch.completionTokens !== undefined) values.completionTokens = patch.completionTokens;
    if (patch.costYuan !== undefined) values.costYuan = toDecimalString(patch.costYuan);
    if (Object.keys(values).length === 0) return;
    await db.update(aiWorkflowRuns).set(values as any).where(eq(aiWorkflowRuns.id, runId));
  }

  /** 终态落库：status / error_code / error_message（截断 500）/ fallback_used / duration_ms */
  async finishRun(runId: number, patch: RunFinishPatch): Promise<void> {
    const db = getDb();
    const values: Record<string, any> = {
      status: patch.status,
      currentNodeKey: patch.currentNodeKey ?? null,
      totalSteps: patch.totalSteps,
      llmCalls: patch.llmCalls,
      toolCalls: patch.toolCalls,
      promptTokens: patch.promptTokens,
      completionTokens: patch.completionTokens,
      costYuan: toDecimalString(patch.costYuan ?? 0),
      durationMs: patch.durationMs,
      errorCode: patch.errorCode ?? null,
      errorMessage: patch.errorMessage ? String(patch.errorMessage).slice(0, 500) : null,
      fallbackUsed: Boolean(patch.fallbackUsed),
      finishedAt: new Date(),
    };
    await db.update(aiWorkflowRuns).set(values as any).where(eq(aiWorkflowRuns.id, runId));
  }

  /**
   * 回落旧路径后补标记：只置 fallback_used=1，保留引擎写入的 status/error_code/error_message
   * （拆解 T23 要求「run 记 fallback_used=1 且 error_code 保留原错误」）
   */
  async markFallbackUsed(runId: number): Promise<void> {
    const db = getDb();
    await db.update(aiWorkflowRuns)
      .set({ fallbackUsed: true } as any)
      .where(eq(aiWorkflowRuns.id, runId));
  }

  /** 写一条节点 trace（重试时每次尝试一条，attempt_no 递增） */
  async createStepRun(input: StepRunInput): Promise<number> {
    const db = getDb();
    const result = await db.insert(aiWorkflowStepRuns).values({
      uuid: generateUuid(),
      runId: input.runId,
      nodeKey: input.nodeKey.slice(0, 64),
      nodeType: input.nodeType.slice(0, 16),
      handlerKey: input.handlerKey ? input.handlerKey.slice(0, 64) : null,
      seq: input.seq,
      status: input.status,
      attemptNo: input.attemptNo,
      inputSummary: input.inputSummary ? input.inputSummary.slice(0, 500) : null,
      outputSummary: input.outputSummary ? input.outputSummary.slice(0, 500) : null,
      inputJson: input.inputJson ?? null,
      outputJson: input.outputJson ?? null,
      errorMessage: input.errorMessage ?? null,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      startedAt: input.startedAt,
      finishedAt: input.finishedAt ?? null,
    } as any).$returningId();
    return Number(result[0]?.id);
  }

  async getRunById(runId: number) {
    const db = getDb();
    const rows = await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, runId)).limit(1);
    return rows[0] || null;
  }

  /** 节点 trace 列表（瘦投影，按 seq 升序；排序列有索引 idx_ai_wf_step_run_seq） */
  async getRunStepsLean(runId: number): Promise<StepRunLean[]> {
    const db = getDb();
    const rows = await db
      .select({
        id: aiWorkflowStepRuns.id,
        nodeKey: aiWorkflowStepRuns.nodeKey,
        nodeType: aiWorkflowStepRuns.nodeType,
        handlerKey: aiWorkflowStepRuns.handlerKey,
        seq: aiWorkflowStepRuns.seq,
        status: aiWorkflowStepRuns.status,
        attemptNo: aiWorkflowStepRuns.attemptNo,
        inputSummary: aiWorkflowStepRuns.inputSummary,
        outputSummary: aiWorkflowStepRuns.outputSummary,
        durationMs: aiWorkflowStepRuns.durationMs,
        startedAt: aiWorkflowStepRuns.startedAt,
        finishedAt: aiWorkflowStepRuns.finishedAt,
        createdAt: aiWorkflowStepRuns.createdAt,
      })
      .from(aiWorkflowStepRuns)
      .where(eq(aiWorkflowStepRuns.runId, runId))
      .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
    return rows as StepRunLean[];
  }

  /**
   * resume 的断点数据源：按 runId 取所有 SUCCESS 节点的 output_json
   * 同一节点多次尝试时以最后一条成功记录为准。
   */
  async getSuccessfulOutputs(runId: number): Promise<Record<string, any>> {
    const db = getDb();
    const rows = await db
      .select({
        nodeKey: aiWorkflowStepRuns.nodeKey,
        outputJson: aiWorkflowStepRuns.outputJson,
      })
      .from(aiWorkflowStepRuns)
      .where(and(eq(aiWorkflowStepRuns.runId, runId), eq(aiWorkflowStepRuns.status, 'SUCCESS')))
      .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
    const outputs: Record<string, any> = {};
    for (const row of rows) {
      try {
        outputs[row.nodeKey] = row.outputJson ? JSON.parse(row.outputJson) : null;
      } catch {
        logger.warn(`[ai-workflow] resume 解析节点输出失败，按无输出处理: runId=${runId}, node=${row.nodeKey}`);
        outputs[row.nodeKey] = null;
      }
    }
    return outputs;
  }

  /**
   * resume 时恢复本次执行入参：取最早一条 trace 的 input_json.input
   * （run 主表按口径不放大字段，初始入参只落在 step_runs）
   */
  async getRunInput(runId: number): Promise<Record<string, any>> {
    const db = getDb();
    const rows = await db
      .select({ inputJson: aiWorkflowStepRuns.inputJson })
      .from(aiWorkflowStepRuns)
      .where(eq(aiWorkflowStepRuns.runId, runId))
      .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id))
      .limit(1);
    const raw = rows[0]?.inputJson;
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      const input = parsed?.input;
      return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    } catch {
      logger.warn(`[ai-workflow] resume 解析初始入参失败，按空入参处理: runId=${runId}`);
      return {};
    }
  }

  /**
   * run 列表（瘦投影，拆解 T27）：不 select input/output 大字段，排序走索引列
   * （idx_ai_wf_run_wf_started / idx_ai_wf_run_status_started）。
   */
  async listRunsLean(params: {
    page: number;
    pageSize: number;
    workflowId?: number;
    status?: string;
    bizKey?: string;
  }): Promise<{ list: Record<string, any>[]; total: number }> {
    const db = getDb();
    const conds: any[] = [];
    if (params.workflowId) conds.push(eq(aiWorkflowRuns.workflowId, params.workflowId));
    if (params.status) conds.push(eq(aiWorkflowRuns.status, params.status));
    if (params.bizKey) conds.push(eq(aiWorkflowRuns.bizKey, params.bizKey));
    const where = conds.length ? and(...conds) : undefined;
    const offset = (Math.max(1, params.page) - 1) * params.pageSize;

    const projection = {
      id: aiWorkflowRuns.id,
      workflowId: aiWorkflowRuns.workflowId,
      versionId: aiWorkflowRuns.versionId,
      runNo: aiWorkflowRuns.runNo,
      triggerType: aiWorkflowRuns.triggerType,
      triggerUserId: aiWorkflowRuns.triggerUserId,
      bizKey: aiWorkflowRuns.bizKey,
      status: aiWorkflowRuns.status,
      currentNodeKey: aiWorkflowRuns.currentNodeKey,
      totalSteps: aiWorkflowRuns.totalSteps,
      llmCalls: aiWorkflowRuns.llmCalls,
      toolCalls: aiWorkflowRuns.toolCalls,
      costYuan: aiWorkflowRuns.costYuan,
      durationMs: aiWorkflowRuns.durationMs,
      errorCode: aiWorkflowRuns.errorCode,
      errorMessage: aiWorkflowRuns.errorMessage,
      fallbackUsed: aiWorkflowRuns.fallbackUsed,
      startedAt: aiWorkflowRuns.startedAt,
      finishedAt: aiWorkflowRuns.finishedAt,
    };

    const base: any = db.select(projection).from(aiWorkflowRuns);
    const listQuery = (where ? base.where(where) : base)
      .orderBy(desc(aiWorkflowRuns.startedAt), desc(aiWorkflowRuns.id))
      .limit(params.pageSize)
      .offset(offset);
    const list = await listQuery;

    const countBase: any = db.select({ total: sql<number>`count(*)` }).from(aiWorkflowRuns);
    const countQuery = where ? countBase.where(where) : countBase;
    const [countRow] = await countQuery;
    return { list, total: Number(countRow?.total ?? 0) };
  }

  /**
   * 单条 step 详情（唯一读取 input_json / output_json 的入口，拆解 T29）。
   * 每个 JSON 最多返回 32KB，超长截断并显式置 truncated 标记。
   */
  async getStepDetail(stepId: number) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(aiWorkflowStepRuns)
      .where(eq(aiWorkflowStepRuns.id, stepId))
      .limit(1);
    if (!row) return null;
    const LIMIT = 32 * 1024;
    const clip = (value: string | null) => {
      if (value == null) return { value: null as string | null, truncated: false };
      const text = String(value);
      return text.length > LIMIT
        ? { value: text.slice(0, LIMIT), truncated: true }
        : { value: text, truncated: false };
    };
    const input = clip(row.inputJson);
    const output = clip(row.outputJson);
    return {
      ...row,
      inputJson: input.value,
      outputJson: output.value,
      inputJsonTruncated: input.truncated,
      outputJsonTruncated: output.truncated,
    };
  }

  /**
   * 服务重启兜底：把遗留 RUNNING / PENDING 的 run 置 INTERRUPTED（拆解 T16）
   * 只改状态，不删数据；重复执行安全（第二次没有可改的行）。
   */
  async interruptStaleRuns(): Promise<number> {
    const db = getDb();
    const result: any = await db
      .update(aiWorkflowRuns)
      .set({ status: 'INTERRUPTED', errorMessage: '服务重启，执行中断', finishedAt: new Date() } as any)
      .where(and(inArray(aiWorkflowRuns.status, ['RUNNING', 'PENDING'] as any), isNull(aiWorkflowRuns.finishedAt)));
    const affected = Number(result?.[0]?.affectedRows ?? 0);
    if (affected > 0) logger.warn(`服务重启，${affected} 条 RUNNING/PENDING 工作流执行记录已置为 INTERRUPTED`);
    return affected;
  }
}

export const aiWorkflowRunService = new AiWorkflowRunService();
