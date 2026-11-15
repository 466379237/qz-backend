import { logger } from '../utils/logger.js';
import { WorkflowError, type WorkflowRunOutcome } from '../modules/ai-workflow/types.js';
import { resumeWorkflowRun } from '../modules/ai-workflow/engine.js';
import { aiWorkflowRunService } from './aiWorkflowRun.service.js';

/**
 * 跨层续跑：先续跑当前 run，再沿 parent_run_id 逐级续跑父 run。
 *
 * 背景：子工作流挂起在人工确认时父 run 也挂成 WAITING_APPROVAL；
 * 用户批准后必须先让子 run 跑完，父 run 才有条件从 workflow 节点继续。
 *
 * 约束：
 *   1) 子 run 续跑后仍 WAITING_APPROVAL（又碰到下一个确认节点）时，父 run 保持挂起；
 *   2) 只有父 run 处于 WAITING_APPROVAL 才续跑，避免误跑已完成/已失败的父流程；
 *   3) 最多向上 3 层（与子工作流最大调用深度一致）；
 *   4) 同一 run 的续跑在进程内串行，防并发重复执行。
 */

const MAX_CHAIN_DEPTH = 3;

/** 同一 run 的续跑串行化（进程内），保证「一次批准只产生一条续跑」 */
const resumingRuns = new Set<number>();

export interface ResumeChainResult {
  /** 直接受审批影响的那条 run 的续跑结果 */
  run: WorkflowRunOutcome | null;
  /** 续跑错误（含父链续跑错误），已转成可读文案 */
  error: string | null;
  /** 父链续跑摘要，便于审计「到底续到了哪一层」 */
  ancestors: Array<{ runId: number; status: string }>;
}

function toResumeError(error: unknown): string {
  return error instanceof WorkflowError
    ? `[${error.errorCode}] ${error.message}`
    : String((error as any)?.message ?? error);
}

/** 续跑单条 run（进程内去重）；返回 null 表示已在续跑中 */
async function resumeOnce(runId: number): Promise<{ run: WorkflowRunOutcome | null; error: string | null }> {
  if (resumingRuns.has(runId)) {
    return { run: null, error: 'ALREADY_RESUMING: 该执行已在续跑中，本次操作只更新待办状态' };
  }
  resumingRuns.add(runId);
  try {
    return { run: await resumeWorkflowRun(runId), error: null };
  } catch (error: any) {
    logger.error(`[ai-workflow] run 续跑失败: runId=${runId}, ${error?.message || error}`);
    return { run: null, error: toResumeError(error) };
  } finally {
    resumingRuns.delete(runId);
  }
}

/**
 * 续跑 runId 及其父链。
 * 审批接口与聊天确认共用，避免两处各写一份「子完成后要不要续父」的判定。
 */
export async function resumeRunAndAncestors(runId: number): Promise<ResumeChainResult> {
  const immediate = await resumeOnce(Number(runId));
  const result: ResumeChainResult = { run: immediate.run, error: immediate.error, ancestors: [] };
  if (!immediate.run) return result;

  // 子 run 仍挂起（或失败）时不推进父流程：失败也要推进，让父流程以明确错误结束
  if (String(immediate.run.status) === 'WAITING_APPROVAL') return result;

  let current = await aiWorkflowRunService.getRunById(Number(runId));
  let lastStatus = String(immediate.run.status);

  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth += 1) {
    const parentRunId = current?.parentRunId == null ? null : Number(current.parentRunId);
    if (!parentRunId) break;
    const parent = await aiWorkflowRunService.getRunById(parentRunId);
    if (!parent || String(parent.status) !== 'WAITING_APPROVAL') break;

    const resumed = await resumeOnce(parentRunId);
    if (!resumed.run) {
      result.error = result.error || resumed.error;
      break;
    }
    result.ancestors.push({ runId: parentRunId, status: String(resumed.run.status) });
    // 父 run 又挂起在它自己的确认节点：停止上溯，等下一次审批
    if (String(resumed.run.status) === 'WAITING_APPROVAL') break;

    current = parent;
    lastStatus = String(resumed.run.status);
    logger.info(`[ai-workflow] 父 run 续跑完成: parentRunId=${parentRunId}, status=${lastStatus}`);
  }

  return result;
}
