import { Context } from 'hono';
import { success, fail, paginated } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { WorkflowError } from '../modules/ai-workflow/types.js';
import { resumeWorkflowRun } from '../modules/ai-workflow/engine.js';
import { aiWorkflowApprovalService, type ApprovalActor } from '../services/aiWorkflowApproval.service.js';

/**
 * 人工确认待办控制器（C-F approval）
 *
 * 权限口径（服务层强制，控制器只做透传）：
 *   发起人不能自批；确认人必须命中 approverUserIds 或 approverRoles。
 *
 * 幂等：批准/拒绝走状态条件更新，重复或并发只生效一次；
 *       续跑在同一进程内用 Set 去重，避免两条续跑把同一条 run 执行两次。
 */

/** 同一 run 的续跑串行化（进程内），保证「一次批准只产生一条续跑」 */
const resumingRuns = new Set<number>();

function failFromWorkflowError(error: unknown) {
  if (error instanceof WorkflowError) {
    return fail(error.code, `[${error.errorCode}] ${error.message}`);
  }
  return null;
}

function actorOf(c: Context): ApprovalActor {
  const user = c.get('user');
  return {
    id: Number(user?.id ?? 0),
    role: String(user?.role ?? ''),
    username: user?.username ? String(user.username) : undefined,
  };
}

async function decideAndResume(c: Context, decision: 'APPROVE' | 'REJECT') {
  const approvalId = Number(c.req.param('id'));
  if (!Number.isFinite(approvalId) || approvalId <= 0) return c.json(fail(1001, 'approvalId 不合法'));

  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  const comment = body?.comment ?? body?.decisionComment ?? null;

  const actor = actorOf(c);
  try {
    const approval = await aiWorkflowApprovalService.decide(approvalId, actor, decision, comment);

    let run: any = null;
    let resumeError: string | null = null;
    if (resumingRuns.has(approval.runId)) {
      resumeError = 'ALREADY_RESUMING: 该执行已在续跑中，本次操作只更新待办状态';
    } else {
      resumingRuns.add(approval.runId);
      try {
        run = await resumeWorkflowRun(approval.runId);
      } catch (error: any) {
        // 决策已落库成功，续跑失败不回滚决策：把原因带回给调用方，便于人工介入
        resumeError = error instanceof WorkflowError
          ? `[${error.errorCode}] ${error.message}`
          : String(error?.message ?? error);
        logger.error(`[approval] run 续跑失败: runId=${approval.runId}, ${resumeError}`);
      } finally {
        resumingRuns.delete(approval.runId);
      }
    }

    logger.info(
      `[approval] ${decision} approvalId=${approvalId} run=${approval.runId} by=${actor.id}(${actor.role}) ` +
      `status=${approval.status} runStatus=${run?.status ?? '-'}`,
    );
    return c.json(success({ approval, run, resumeError }));
  } catch (error: any) {
    const mapped = failFromWorkflowError(error);
    if (mapped) return c.json(mapped);
    logger.error('处理人工确认失败:', error.message);
    return c.json(fail(5000, '服务器内部错误'));
  }
}

export const aiWorkflowApprovalController = {
  /** GET /api/v1/ai-workflows/approvals —— 待办/审计列表（登录可见，按 run/状态/流程过滤） */
  async list(c: Context) {
    try {
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const rawPageSize = parseInt(c.req.query('pageSize') || '20', 10) || 20;
      const pageSize = Math.min(Math.max(1, rawPageSize), 100);
      const runIdRaw = c.req.query('runId');
      const runId = runIdRaw ? Number(runIdRaw) : undefined;
      if (runIdRaw && !Number.isFinite(runId)) return c.json(fail(1001, 'runId 必须是数字'));

      // 惰性超时：列表读取前先物化到期待办，避免依赖后台定时任务
      await aiWorkflowApprovalService.sweepExpired();

      const result = await aiWorkflowApprovalService.list({
        page,
        pageSize,
        runId,
        status: c.req.query('status') || undefined,
        workflowKey: c.req.query('workflowKey') || undefined,
        nodeKey: c.req.query('nodeKey') || undefined,
      }, actorOf(c));
      return c.json(paginated(result.items, result.total, page, pageSize));
    } catch (error: any) {
      logger.error('查询人工确认待办失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** GET /api/v1/ai-workflows/approvals/:id —— 单条待办（含上游摘要，审计用） */
  async detail(c: Context) {
    const approvalId = Number(c.req.param('id'));
    if (!Number.isFinite(approvalId) || approvalId <= 0) return c.json(fail(1001, 'approvalId 不合法'));
    try {
      const row = (await aiWorkflowApprovalService.materializeExpiry(approvalId))
        ?? (await aiWorkflowApprovalService.getById(approvalId));
      if (!row) return c.json(fail(1005, '待办不存在'));
      const permission = aiWorkflowApprovalService.canDecide(row, actorOf(c));
      return c.json(success({ ...row, decidable: permission.decidable, undecidableReason: permission.reason }));
    } catch (error: any) {
      logger.error('查询人工确认详情失败:', error.message);
      return c.json(fail(5000, '服务器内部错误'));
    }
  },

  /** POST /api/v1/ai-workflows/approvals/:id/approve —— 批准并从该节点之后续跑 */
  async approve(c: Context) {
    return decideAndResume(c, 'APPROVE');
  },

  /** POST /api/v1/ai-workflows/approvals/:id/reject —— 拒绝：run 以 APPROVAL_REJECTED 结束 */
  async reject(c: Context) {
    return decideAndResume(c, 'REJECT');
  },
};
