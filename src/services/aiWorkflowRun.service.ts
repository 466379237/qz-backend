import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  aiWorkflowIdempotency,
  aiWorkflowRuns,
  aiWorkflowRunVars,
  aiWorkflows,
  aiWorkflowStepRuns,
} from '../db/schema.js';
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
  /** C-D5：影子执行标记，随 run 落库 */
  shadowMode?: boolean;
  /** 执行场景：NULL=正式，TRIAL=编辑器草稿试运行 */
  runScene?: 'TRIAL' | null;
  /** 父 run id：子工作流调用时写入（跨层等待的父子续跑依据） */
  parentRunId?: number | null;
  /** 父 run 中发起调用的 workflow 节点 key */
  parentNodeKey?: string | null;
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
  /** 细分错误码（QUOTA_DAILY_EXCEEDED 等），与 error_code 数值并存 */
  errorCodeName?: string | null;
  /** C-C 迭代作用域（单节点执行传 null） */
  iterationNo?: number | null;
  iterationKey?: string | null;
  parentStepId?: number | null;
  /** branch 命中的边 / 实际走过的边 */
  edgeKey?: string | null;
  /** 是否声明写副作用 */
  writeEffect?: boolean;
  /** 影子模式被写守卫拦截 */
  shadowBlocked?: boolean;
  /** 影子模式 propose 的写入描述 */
  wouldWriteJson?: string | null;
  /** C-F：本次节点引用的提示词资产与版本（未引用为 null） */
  promptAssetKey?: string | null;
  promptAssetVersionId?: number | null;
  promptAssetVersionNo?: number | null;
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
  /** 细分错误码：error_code 数值口径不变，明细走本字段 */
  errorCodeName?: string | null;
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
  /** C-C 迭代作用域：容器子步骤才有值，主链步骤为 null（前端据此判断是否展示批次面板） */
  iterationNo: number | null;
  iterationKey: string | null;
  /** 容器父步骤 id：子步骤指向所属 batch 容器；主链/容器步骤为 null */
  parentStepId: number | null;
  /** C-F：该步引用的提示词资产版本（未引用为 null），run 详情可直接回答「用了哪版提示词」 */
  promptAssetKey?: string | null;
  promptAssetVersionId?: number | null;
  promptAssetVersionNo?: number | null;
  /** 完整错误原文（前 2000 字），前端直接展示命中原因 */
  errorMessage?: string | null;
  /** 细分错误码，供批次视图归类，不再依赖文案匹配 */
  errorCodeName?: string | null;
}

/** C-C5 迭代步骤投影：用于按项续跑（只取判定所需列） */
export interface IterationStepLean {
  id: number;
  nodeKey: string;
  nodeType: string;
  status: string;
  iterationNo: number | null;
  iterationKey: string | null;
  parentStepId: number | null;
  outputJson: string | null;
  seq: number;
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

/**
 * MySQL 唯一键冲突（ER_DUP_ENTRY 1062）；其他错误照常抛出。
 * Drizzle 会把驱动错误包成 DrizzleQueryError，真正的 code/errno/sqlMessage 在 cause 链上，
 * 必须逐层展开，否则幂等占键在真实库上会直接把 1062 抛给调用方（C-D3 真跑发现的回归）。
 */
function isDuplicateKeyError(error: any): boolean {
  let cursor: any = error;
  for (let depth = 0; cursor && depth < 5; depth += 1) {
    if (cursor?.errno === 1062 || cursor?.code === 'ER_DUP_ENTRY'
      || String(cursor?.message ?? '').includes('Duplicate entry')
      || String(cursor?.sqlMessage ?? '').includes('Duplicate entry')) {
      return true;
    }
    cursor = cursor?.cause;
  }
  return false;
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
      runScene: input.runScene ?? null,
      triggerUserId: input.userId,
      bizKey: input.bizKey ?? null,
      status: 'PENDING',
      shadowMode: Boolean(input.shadowMode),
      parentRunId: input.parentRunId ?? null,
      parentNodeKey: input.parentNodeKey ? String(input.parentNodeKey).slice(0, 64) : null,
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
      errorCodeName: patch.errorCodeName ? String(patch.errorCodeName).slice(0, 64) : null,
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
      errorCodeName: input.errorCodeName ? input.errorCodeName.slice(0, 64) : null,
      iterationNo: input.iterationNo ?? null,
      iterationKey: input.iterationKey ?? null,
      parentStepId: input.parentStepId ?? null,
      edgeKey: input.edgeKey ? input.edgeKey.slice(0, 160) : null,
      writeEffect: Boolean(input.writeEffect),
      shadowBlocked: input.shadowBlocked ? 1 : 0,
      wouldWriteJson: input.wouldWriteJson ?? null,
      promptAssetKey: input.promptAssetKey ? input.promptAssetKey.slice(0, 64) : null,
      promptAssetVersionId: input.promptAssetVersionId ?? null,
      promptAssetVersionNo: input.promptAssetVersionNo ?? null,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      startedAt: input.startedAt,
      finishedAt: input.finishedAt ?? null,
    } as any).$returningId();
    return Number(result[0]?.id);
  }

  /**
   * C-B4：变量写后快照（UPSERT）
   * 写一次不可变由上层 collectVariableWrites 保证；这里用唯一键兜底并发与重放。
   */
  async upsertRunVar(runId: number, varName: string, value: any, sourceNodeKey: string): Promise<void> {
    const db = getDb();
    const valueJson = JSON.stringify(value === undefined ? null : value);
    await db.insert(aiWorkflowRunVars).values({
      uuid: generateUuid(),
      runId,
      varName: varName.slice(0, 64),
      valueJson: valueJson ?? 'null',
      sourceNodeKey: sourceNodeKey.slice(0, 64),
    } as any).onDuplicateKeyUpdate({
      set: { valueJson: valueJson ?? 'null', updatedAt: new Date() } as any,
    });
  }

  /** C-B4：resume 前恢复变量快照（含首次写入节点，用于重建写冲突归属表） */
  async getRunVars(runId: number): Promise<Array<{ varName: string; value: any; sourceNodeKey: string }>> {
    const db = getDb();
    const rows = await db
      .select({
        varName: aiWorkflowRunVars.varName,
        valueJson: aiWorkflowRunVars.valueJson,
        sourceNodeKey: aiWorkflowRunVars.sourceNodeKey,
      })
      .from(aiWorkflowRunVars)
      .where(eq(aiWorkflowRunVars.runId, runId))
      .orderBy(asc(aiWorkflowRunVars.id));
    return rows.map((row) => {
      let value: any = null;
      try {
        value = row.valueJson ? JSON.parse(row.valueJson) : null;
      } catch {
        logger.warn(`[ai-workflow] resume 解析变量失败，按 null 处理: runId=${runId}, var=${row.varName}`);
      }
      return { varName: row.varName, value, sourceNodeKey: row.sourceNodeKey };
    });
  }

  /**
   * C-D3：预留幂等键（先占键再建 run，避免并发下同键建出两条 run）
   * 返回 acquired=false 时 runId 可能为 null（另一请求刚占键还没建完 run）。
   */
  async reserveIdempotency(workflowId: number, idemKey: string): Promise<{ acquired: boolean; runId: number | null }> {
    const db = getDb();
    try {
      await db.insert(aiWorkflowIdempotency).values({
        uuid: generateUuid(),
        workflowId,
        idemKey: idemKey.slice(0, 128),
        runId: null,
      } as any);
      return { acquired: true, runId: null };
    } catch (error: any) {
      if (!isDuplicateKeyError(error)) throw error;
      const [row] = await db
        .select({ runId: aiWorkflowIdempotency.runId })
        .from(aiWorkflowIdempotency)
        .where(and(eq(aiWorkflowIdempotency.workflowId, workflowId), eq(aiWorkflowIdempotency.idemKey, idemKey)))
        .limit(1);
      return { acquired: false, runId: row?.runId == null ? null : Number(row.runId) };
    }
  }

  /** 建 run 后把幂等键绑定到 runId（同键后续触发直接返回该 run） */
  async bindIdempotencyRun(workflowId: number, idemKey: string, runId: number): Promise<void> {
    const db = getDb();
    await db.update(aiWorkflowIdempotency)
      .set({ runId, updatedAt: new Date() } as any)
      .where(and(eq(aiWorkflowIdempotency.workflowId, workflowId), eq(aiWorkflowIdempotency.idemKey, idemKey)));
  }

  /** 建 run 失败时释放未绑定的幂等预留（run_id 仍为 NULL 的行），避免同键永久卡死 */
  async releaseIdempotency(workflowId: number, idemKey: string): Promise<void> {
    const db = getDb();
    await db.delete(aiWorkflowIdempotency)
      .where(and(
        eq(aiWorkflowIdempotency.workflowId, workflowId),
        eq(aiWorkflowIdempotency.idemKey, idemKey),
        isNull(aiWorkflowIdempotency.runId),
      ));
  }

  async getRunById(runId: number) {
    const db = getDb();
    const rows = await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, runId)).limit(1);
    return rows[0] || null;
  }

  /**
   * 父 run 的某个 workflow 节点最近一次发起的子 run。
   * 跨层等待的 resume 靠它判断「子流程是已完成、仍挂起还是失败」，避免重复建 run / 重复扣费。
   */
  async findChildRun(parentRunId: number, parentNodeKey: string) {
    const db = getDb();
    const rows = await db
      .select({
        id: aiWorkflowRuns.id,
        runNo: aiWorkflowRuns.runNo,
        workflowId: aiWorkflowRuns.workflowId,
        versionId: aiWorkflowRuns.versionId,
        status: aiWorkflowRuns.status,
        triggerUserId: aiWorkflowRuns.triggerUserId,
        bizKey: aiWorkflowRuns.bizKey,
      })
      .from(aiWorkflowRuns)
      .where(and(
        eq(aiWorkflowRuns.parentRunId, Number(parentRunId)),
        eq(aiWorkflowRuns.parentNodeKey, String(parentNodeKey).slice(0, 64)),
      ))
      .orderBy(desc(aiWorkflowRuns.id))
      .limit(1);
    return rows[0] || null;
  }

  /**
   * 父 run 最近一次发起的子 run（不限定节点）。
   * 聊天入口只拿到父 runId 时，用它定位当前挂起在哪条子流程上。
   */
  async findLatestChildRun(parentRunId: number) {
    const db = getDb();
    const rows = await db
      .select({
        id: aiWorkflowRuns.id,
        runNo: aiWorkflowRuns.runNo,
        workflowId: aiWorkflowRuns.workflowId,
        workflowKey: aiWorkflows.workflowKey,
        status: aiWorkflowRuns.status,
        parentNodeKey: aiWorkflowRuns.parentNodeKey,
      })
      .from(aiWorkflowRuns)
      .innerJoin(aiWorkflows, eq(aiWorkflows.id, aiWorkflowRuns.workflowId))
      .where(eq(aiWorkflowRuns.parentRunId, Number(parentRunId)))
      .orderBy(desc(aiWorkflowRuns.id))
      .limit(1);
    return rows[0] || null;
  }

  /**
   * 单个节点的最近一次成功输出（聊天读总工作流的 intent 结果用）。
   * 不走 getSuccessfulOutputs，避免把整条 run 的所有大字段都读出来。
   */
  async getNodeOutput(runId: number, nodeKey: string): Promise<any> {
    const db = getDb();
    const rows = await db
      .select({ outputJson: aiWorkflowStepRuns.outputJson })
      .from(aiWorkflowStepRuns)
      .where(and(
        eq(aiWorkflowStepRuns.runId, Number(runId)),
        eq(aiWorkflowStepRuns.nodeKey, String(nodeKey)),
        eq(aiWorkflowStepRuns.status, 'SUCCESS'),
      ))
      .orderBy(desc(aiWorkflowStepRuns.seq), desc(aiWorkflowStepRuns.id))
      .limit(1);
    const raw = rows[0]?.outputJson;
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      logger.warn(`[ai-workflow] 解析节点输出失败: runId=${runId}, node=${nodeKey}`);
      return null;
    }
  }

  /**
   * run 的最终输出：取 end 节点最后一条成功 trace 的 output_json。
   * 子流程完成后父流程复用该输出，不需要再重跑子流程。
   */
  async getRunFinalOutput(runId: number): Promise<any> {
    const db = getDb();
    const rows = await db
      .select({ outputJson: aiWorkflowStepRuns.outputJson })
      .from(aiWorkflowStepRuns)
      .where(and(
        eq(aiWorkflowStepRuns.runId, Number(runId)),
        eq(aiWorkflowStepRuns.nodeType, 'end'),
        eq(aiWorkflowStepRuns.status, 'SUCCESS'),
      ))
      .orderBy(desc(aiWorkflowStepRuns.seq), desc(aiWorkflowStepRuns.id))
      .limit(1);
    const raw = rows[0]?.outputJson;
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      logger.warn(`[ai-workflow] 解析 run 最终输出失败: runId=${runId}`);
      return null;
    }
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
        // C-C 迭代作用域（瘦字段，不含 input_json/output_json，避免首屏过大）
        iterationNo: aiWorkflowStepRuns.iterationNo,
        iterationKey: aiWorkflowStepRuns.iterationKey,
        parentStepId: aiWorkflowStepRuns.parentStepId,
        promptAssetKey: aiWorkflowStepRuns.promptAssetKey,
        promptAssetVersionId: aiWorkflowStepRuns.promptAssetVersionId,
        promptAssetVersionNo: aiWorkflowStepRuns.promptAssetVersionNo,
        // 批次视图失败归类：前端按 errorCodeName 判断，不再匹配 errorMessage 文案
        errorMessage: aiWorkflowStepRuns.errorMessage,
        errorCodeName: aiWorkflowStepRuns.errorCodeName,
      })
      .from(aiWorkflowStepRuns)
      .where(eq(aiWorkflowStepRuns.runId, runId))
      .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
    return rows as StepRunLean[];
  }

  /**
   * C-C5：按项续跑的数据源——容器子步骤（带 iteration_no / iteration_key / parent_step_id）
   * 只查指定容器父步骤下的记录，避免把主链步骤误当成迭代步骤。
   */
  async getIterationSteps(parentStepId: number): Promise<IterationStepLean[]> {
    const db = getDb();
    const rows = await db
      .select({
        id: aiWorkflowStepRuns.id,
        nodeKey: aiWorkflowStepRuns.nodeKey,
        nodeType: aiWorkflowStepRuns.nodeType,
        status: aiWorkflowStepRuns.status,
        iterationNo: aiWorkflowStepRuns.iterationNo,
        iterationKey: aiWorkflowStepRuns.iterationKey,
        parentStepId: aiWorkflowStepRuns.parentStepId,
        outputJson: aiWorkflowStepRuns.outputJson,
        seq: aiWorkflowStepRuns.seq,
      })
      .from(aiWorkflowStepRuns)
      .where(eq(aiWorkflowStepRuns.parentStepId, parentStepId))
      .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
    return rows.map((row) => ({
      ...row,
      iterationNo: row.iterationNo == null ? null : Number(row.iterationNo),
      parentStepId: row.parentStepId == null ? null : Number(row.parentStepId),
    })) as IterationStepLean[];
  }

  /**
   * C-C5：resume 时找回上一次未完成的容器步骤行（复用其 id 作为子步骤 parent_step_id）
   * 已 SUCCESS 的容器不会走到这里（主循环按 resumeOutputs 直接跳过整批）。
   */
  async findOpenBatchStep(runId: number, nodeKey: string): Promise<{ id: number; status: string } | null> {
    const db = getDb();
    const [row] = await db
      .select({ id: aiWorkflowStepRuns.id, status: aiWorkflowStepRuns.status })
      .from(aiWorkflowStepRuns)
      .where(and(
        eq(aiWorkflowStepRuns.runId, runId),
        eq(aiWorkflowStepRuns.nodeKey, nodeKey),
        eq(aiWorkflowStepRuns.nodeType, 'batch'),
      ))
      .orderBy(desc(aiWorkflowStepRuns.seq), desc(aiWorkflowStepRuns.id))
      .limit(1);
    if (!row || row.status === 'SUCCESS') return null;
    return { id: Number(row.id), status: row.status };
  }

  /** C-C2：容器步骤行先建 RUNNING，子节点全部结束后再回写终态与聚合结果 */
  async updateStepRun(stepId: number, patch: {
    status?: StepStatus;
    outputSummary?: string | null;
    outputJson?: string | null;
    errorMessage?: string | null;
    errorCodeName?: string | null;
    durationMs?: number;
    finishedAt?: Date | null;
    shadowBlocked?: boolean;
    wouldWriteJson?: string | null;
  }): Promise<void> {
    const db = getDb();
    const values: Record<string, any> = {};
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.outputSummary !== undefined) values.outputSummary = patch.outputSummary;
    if (patch.outputJson !== undefined) values.outputJson = patch.outputJson;
    if (patch.errorMessage !== undefined) values.errorMessage = patch.errorMessage;
    if (patch.errorCodeName !== undefined) values.errorCodeName = patch.errorCodeName;
    if (patch.durationMs !== undefined) values.durationMs = Math.max(0, Math.round(patch.durationMs));
    if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;
    if (patch.shadowBlocked !== undefined) values.shadowBlocked = patch.shadowBlocked ? 1 : 0;
    if (patch.wouldWriteJson !== undefined) values.wouldWriteJson = patch.wouldWriteJson;
    if (Object.keys(values).length === 0) return;
    await db.update(aiWorkflowStepRuns).set(values as any).where(eq(aiWorkflowStepRuns.id, stepId));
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
      runScene: aiWorkflowRuns.runScene,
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
      errorCodeName: aiWorkflowRuns.errorCodeName,
      errorMessage: aiWorkflowRuns.errorMessage,
      fallbackUsed: aiWorkflowRuns.fallbackUsed,
      shadowMode: aiWorkflowRuns.shadowMode,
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
