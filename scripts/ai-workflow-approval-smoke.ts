import 'dotenv/config';
import jwt from 'jsonwebtoken';
import { and, eq, inArray, sql } from 'drizzle-orm';
import app from '../src/app.js';
import { initDatabase, getDb } from '../src/config/database.js';
import { CONFIG } from '../src/config/index.js';
import {
  aiWorkflowApprovals,
  aiWorkflowNodes,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  aiWorkflowVersions,
  aiWorkflows,
  sysConfigs,
  users,
} from '../src/db/schema.js';
import { initToolHandlerRegistry, getToolRegistryStatus } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { runWorkflow, resumeWorkflowRun } from '../src/modules/ai-workflow/engine.js';
import { updateWorkflowConfig } from '../src/modules/ai-workflow/rollout.service.js';
import { generateUuid } from '../src/utils/uuid.js';

/**
 * C-F approval 人工确认节点实测
 *
 * 覆盖（对应验收要求）：
 *   1) 完整批准链路：run 暂停 WAITING_APPROVAL → 批准 → 续跑 SUCCESS，且暂停前节点 trace 不重复；
 *   2) 拒绝链路：run 以 FAILED + APPROVAL_REJECTED 结束；
 *   3) 重复批准 / 并发批准：条件更新只生效一次，不产生两条续跑；
 *   4) 超时：惰性物化 EXPIRED，批准被拒；onTimeout=reject → FAILED(APPROVAL_TIMEOUT)，continue → SUCCESS；
 *   5) 权限：发起人自批被拒、非确认人范围被拒。
 */

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
  }
}

function section(title: string) {
  console.log(`\n===== ${title} =====`);
}

const TS = Date.now();
const REQUESTER_ID = 1;          // 发起人（ADMIN）
const APPROVER_ID = 5;           // 确认人（SUPER_ADMIN，显式名单）
const TEST_KEYS = {
  main: `cfappr_main_${TS}`,
  timeoutReject: `cfappr_tout_reject_${TS}`,
  timeoutContinue: `cfappr_tout_continue_${TS}`,
};

let outsiderUserId = 0;

function tokenFor(userId: number, role: string, username: string) {
  return { Authorization: `Bearer ${jwt.sign({ userId, username, role }, CONFIG.jwtSecret, { expiresIn: '1h' })}` };
}
const requesterToken = tokenFor(REQUESTER_ID, 'ADMIN', 'admin');
const approverToken = tokenFor(APPROVER_ID, 'SUPER_ADMIN', 'ljc');

function definition(approvalConfig: Record<string, any>) {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'r1', nodeType: 'rule', nodeName: '前置', handlerKey: 'noop', seq: 2 },
      { nodeKey: 'appr', nodeType: 'approval', nodeName: '人工确认', seq: 3, config: approvalConfig },
      { nodeKey: 'r2', nodeType: 'rule', nodeName: '后置', handlerKey: 'noop', seq: 4 },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 5 },
    ],
    edges: [
      { from: 'start', to: 'r1' },
      { from: 'r1', to: 'appr' },
      { from: 'appr', to: 'r2' },
      { from: 'r2', to: 'end' },
    ],
  };
}

async function postJson(path: string, headers: Record<string, string>, body?: unknown) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, json: await res.json() as any };
}

async function putJson(path: string, headers: Record<string, string>, body: unknown) {
  const res = await app.request(path, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as any };
}

async function getJson(path: string, headers: Record<string, string>) {
  const res = await app.request(path, { headers });
  return { status: res.status, json: await res.json() as any };
}

async function createPublishedWorkflow(workflowKey: string, approvalConfig: Record<string, any>) {
  const created = await postJson('/api/v1/ai-workflows/workflows', approverToken, {
    workflowKey,
    workflowName: `C-F approval 实测 ${workflowKey}`,
    description: 'approval 实测用，跑完清理',
  });
  if (created.json?.code !== 0) throw new Error(`创建流程失败: ${created.json?.message}`);
  const workflowId = Number(created.json.data.workflowId);
  const saved = await putJson(`/api/v1/ai-workflows/workflows/${workflowKey}/draft`, approverToken, {
    definition: definition(approvalConfig),
    remark: 'approval smoke',
  });
  if (saved.json?.code !== 0) throw new Error(`保存草稿失败: ${saved.json?.message}`);
  const published = await postJson(`/api/v1/ai-workflows/workflows/${workflowKey}/publish`, approverToken, {});
  if (published.json?.code !== 0) throw new Error(`发布失败: ${published.json?.message}`);
  return { workflowId, versionId: Number(published.json.data.publishedVersionId) };
}

/** 按节点统计 step trace（status + 次数），用于证明「暂停前节点没有重复执行」 */
async function stepStats(runId: number) {
  const rows = await getDb()
    .select({
      nodeKey: aiWorkflowStepRuns.nodeKey,
      status: aiWorkflowStepRuns.status,
      count: sql<number>`count(*)`,
    })
    .from(aiWorkflowStepRuns)
    .where(eq(aiWorkflowStepRuns.runId, runId))
    .groupBy(aiWorkflowStepRuns.nodeKey, aiWorkflowStepRuns.status);
  const map = new Map<string, number>();
  for (const row of rows) map.set(`${row.nodeKey}:${row.status}`, Number(row.count));
  return map;
}

async function main() {
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  const registryStatus = getToolRegistryStatus();
  const db = getDb();

  const grayBefore = await db
    .select({ key: sysConfigs.configKey, value: sysConfigs.configValue })
    .from(sysConfigs)
    .where(sql`${sysConfigs.configKey} in ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_stock_eval_v1_enabled')`);
  console.log(`基线灰度: ${grayBefore.map((r) => `${r.key}=${r.value}`).join(' | ')}`);

  const createdRunIds: number[] = [];
  const workflowIds: number[] = [];

  // 临时「非确认人」用户，用来验证权限口径（不在 approverUserIds 里）
  const outsiderName = `cf_smoke_outsider_${TS}`;
  await db.insert(users).values({
    uuid: generateUuid(),
    username: outsiderName,
    passwordHash: 'not-a-real-hash',
    displayName: 'CF Smoke Outsider',
    role: 'ADMIN',
  } as any);
  const [outsider] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, outsiderName))
    .limit(1);
  outsiderUserId = Number(outsider.id);
  const outsiderToken = tokenFor(outsiderUserId, 'ADMIN', outsiderName);
  console.log(`临时非确认人 userId=${outsiderUserId}`);

  try {
    // ---------- 1. 批准链路 ----------
    section('1. 批准链路：run 暂停 → 批准 → 续跑到 SUCCESS（上游 trace 不重复）');
    const mainWf = await createPublishedWorkflow(TEST_KEYS.main, {
      approverUserIds: [APPROVER_ID],
      approverRoles: [],
      timeoutSeconds: 300,
      onTimeout: 'reject',
      prompt: '请确认本次写入（approval smoke）',
      summarySource: 'upstream',
    });
    workflowIds.push(mainWf.workflowId);

    const paused = await runWorkflow({
      workflowKey: TEST_KEYS.main,
      userId: REQUESTER_ID,
      input: { stockCode: '600519' },
    });
    createdRunIds.push(paused.runId);
    check(paused.status === 'WAITING_APPROVAL', `run 状态 WAITING_APPROVAL（实际 ${paused.status}）`, paused.errorMessage);

    const [pausedRunRow] = await db
      .select({ status: aiWorkflowRuns.status, currentNodeKey: aiWorkflowRuns.currentNodeKey })
      .from(aiWorkflowRuns)
      .where(eq(aiWorkflowRuns.id, paused.runId));
    check(pausedRunRow?.currentNodeKey === 'appr', `库里 currentNodeKey=appr（实际 ${pausedRunRow?.currentNodeKey}）`);

    const [pendingRow] = await db
      .select()
      .from(aiWorkflowApprovals)
      .where(and(eq(aiWorkflowApprovals.runId, paused.runId), eq(aiWorkflowApprovals.nodeKey, 'appr')))
      .limit(1);
    check(Boolean(pendingRow), '落了一条待办记录');
    check(pendingRow?.status === 'PENDING', `待办 PENDING（实际 ${pendingRow?.status}）`);
    check(pendingRow?.requestedBy === REQUESTER_ID, `待办记录发起人=${REQUESTER_ID}（实际 ${pendingRow?.requestedBy}）`);
    check(String(pendingRow?.summaryPreview ?? '').length > 0, `待办带上游摘要（${pendingRow?.summaryPreview}）`);
    check(String(pendingRow?.summaryJson ?? '').includes('"source":"upstream"'), `摘要来源标记 upstream（${pendingRow?.summaryJson}）`);

    const beforeApproveStats = await stepStats(paused.runId);
    check(beforeApproveStats.get('start:SUCCESS') === 1, `暂停前 start 只有 1 条 SUCCESS（${beforeApproveStats.get('start:SUCCESS')}）`);
    check(beforeApproveStats.get('r1:SUCCESS') === 1, `暂停前 r1 只有 1 条 SUCCESS（${beforeApproveStats.get('r1:SUCCESS')}）`);
    check(beforeApproveStats.get('appr:WAITING') === 1, `approval 写 WAITING trace（${beforeApproveStats.get('appr:WAITING')}）`);

    const listMine = await getJson(`/api/v1/ai-workflows/approvals?runId=${paused.runId}`, requesterToken);
    check(listMine.json?.code === 0 && listMine.json?.data?.list?.length === 1, `GET /approvals 查到 1 条待办`);
    check(listMine.json?.data?.list?.[0]?.decidable === false, '发起人视角 decidable=false');
    check(listMine.json?.data?.list?.[0]?.undecidableReason === 'SELF_APPROVAL_FORBIDDEN', '发起人视角原因是 SELF_APPROVAL_FORBIDDEN');

    // 权限：自批
    const selfApprove = await postJson(`/api/v1/ai-workflows/approvals/${pendingRow.id}/approve`, requesterToken, {});
    check(selfApprove.json?.code === 1004 && String(selfApprove.json?.message).includes('APPROVAL_FORBIDDEN'), `发起人自批被拒（code=${selfApprove.json?.code}）`, selfApprove.json);
    check(String(selfApprove.json?.message).includes('发起人不能确认'), '自批报错说明发起人不能确认');

    // 权限：不在确认人范围
    const outsiderApprove = await postJson(`/api/v1/ai-workflows/approvals/${pendingRow.id}/approve`, outsiderToken, {});
    check(outsiderApprove.json?.code === 1004 && String(outsiderApprove.json?.message).includes('不在确认人范围'), `非确认人被拒（code=${outsiderApprove.json?.code}）`, outsiderApprove.json);

    // 正常批准
    const approved = await postJson(`/api/v1/ai-workflows/approvals/${pendingRow.id}/approve`, approverToken, { comment: '同意执行' });
    check(approved.json?.code === 0, `批准成功（code=${approved.json?.code}）`, approved.json);
    check(approved.json?.data?.approval?.status === 'APPROVED', `待办 APPROVED（实际 ${approved.json?.data?.approval?.status}）`);
    check(approved.json?.data?.approval?.decidedBy === APPROVER_ID, `decidedBy=${APPROVER_ID}（实际 ${approved.json?.data?.approval?.decidedBy}）`);
    check(approved.json?.data?.run?.status === 'SUCCESS', `续跑后 run=SUCCESS（实际 ${approved.json?.data?.run?.status}）`, approved.json?.data?.run);

    const afterApproveStats = await stepStats(paused.runId);
    check(afterApproveStats.get('start:SUCCESS') === 1, `续跑后 start 仍只有 1 条（${afterApproveStats.get('start:SUCCESS')}）`);
    check(afterApproveStats.get('r1:SUCCESS') === 1, `续跑后 r1 仍只有 1 条（${afterApproveStats.get('r1:SUCCESS')}）`);
    check(afterApproveStats.get('appr:SUCCESS') === 1, `approval 落 1 条 SUCCESS（${afterApproveStats.get('appr:SUCCESS')}）`);
    check(afterApproveStats.get('r2:SUCCESS') === 1, `批准后执行到下游 r2（${afterApproveStats.get('r2:SUCCESS')}）`);
    check(afterApproveStats.get('end:SUCCESS') === 1, `批准后执行到 end（${afterApproveStats.get('end:SUCCESS')}）`);

    const [runRow] = await db
      .select({ status: aiWorkflowRuns.status, errorCode: aiWorkflowRuns.errorCode })
      .from(aiWorkflowRuns)
      .where(eq(aiWorkflowRuns.id, paused.runId));
    check(runRow?.status === 'SUCCESS' && runRow?.errorCode == null, `库里 run 终态 SUCCESS 且无错误码（${runRow?.status}/${runRow?.errorCode}）`);

    // ---------- 2. 重复批准 ----------
    section('2. 幂等：同一待办二次批准被拒，不产生第二条续跑');
    const again = await postJson(`/api/v1/ai-workflows/approvals/${pendingRow.id}/approve`, approverToken, {});
    check(again.json?.code === 2001 && String(again.json?.message).includes('APPROVAL_ALREADY_DECIDED'), `重复批准被拒（code=${again.json?.code}）`, again.json);
    const afterAgainStats = await stepStats(paused.runId);
    check(afterAgainStats.get('r2:SUCCESS') === 1, `重复批准没有产生第二条下游执行（r2=${afterAgainStats.get('r2:SUCCESS')}）`);

    // ---------- 3. 并发批准 ----------
    section('3. 幂等：并发批准两次只生效一次');
    const concurrentRun = await runWorkflow({ workflowKey: TEST_KEYS.main, userId: REQUESTER_ID, input: { stockCode: '000001' } });
    createdRunIds.push(concurrentRun.runId);
    check(concurrentRun.status === 'WAITING_APPROVAL', `并发用例 run 已暂停（${concurrentRun.status}）`);
    const [concurrentApproval] = await db
      .select({ id: aiWorkflowApprovals.id })
      .from(aiWorkflowApprovals)
      .where(and(eq(aiWorkflowApprovals.runId, concurrentRun.runId), eq(aiWorkflowApprovals.nodeKey, 'appr')))
      .limit(1);
    const [r1, r2] = await Promise.all([
      postJson(`/api/v1/ai-workflows/approvals/${concurrentApproval.id}/approve`, approverToken, { comment: '并发 A' }),
      postJson(`/api/v1/ai-workflows/approvals/${concurrentApproval.id}/approve`, approverToken, { comment: '并发 B' }),
    ]);
    const codes = [r1.json?.code, r2.json?.code].sort();
    check(codes.filter((code) => code === 0).length === 1, `两次并发批准只有 1 次成功（codes=${codes.join(',')}）`);
    check(codes.filter((code) => code === 2001).length === 1, `另一次明确返回 2001（codes=${codes.join(',')}）`);
    const concurrentStats = await stepStats(concurrentRun.runId);
    check(concurrentStats.get('r2:SUCCESS') === 1, `并发批准只产生 1 条下游执行（r2=${concurrentStats.get('r2:SUCCESS')}）`);
    check(concurrentStats.get('start:SUCCESS') === 1, `并发批准没有重跑 start（${concurrentStats.get('start:SUCCESS')}）`);

    // ---------- 4. 拒绝链路 ----------
    section('4. 拒绝链路：run 以 FAILED + APPROVAL_REJECTED 结束');
    const rejectRun = await runWorkflow({ workflowKey: TEST_KEYS.main, userId: REQUESTER_ID, input: { stockCode: '300750' } });
    createdRunIds.push(rejectRun.runId);
    const [rejectApproval] = await db
      .select({ id: aiWorkflowApprovals.id })
      .from(aiWorkflowApprovals)
      .where(and(eq(aiWorkflowApprovals.runId, rejectRun.runId), eq(aiWorkflowApprovals.nodeKey, 'appr')))
      .limit(1);
    const rejected = await postJson(`/api/v1/ai-workflows/approvals/${rejectApproval.id}/reject`, approverToken, { comment: '数据口径不对，拒绝' });
    check(rejected.json?.code === 0, `拒绝请求成功（code=${rejected.json?.code}）`, rejected.json);
    check(rejected.json?.data?.approval?.status === 'REJECTED', `待办 REJECTED（实际 ${rejected.json?.data?.approval?.status}）`);
    check(rejected.json?.data?.run?.status === 'FAILED', `run=FAILED（实际 ${rejected.json?.data?.run?.status}）`, rejected.json?.data?.run);
    check(String(rejected.json?.data?.run?.errorMessage ?? '').includes('APPROVAL_REJECTED'), `错误信息含 APPROVAL_REJECTED（${rejected.json?.data?.run?.errorMessage}）`);
    check(rejected.json?.data?.run?.errorCode === 2001, `run errorCode=2001（实际 ${rejected.json?.data?.run?.errorCode}）`);
    const rejectStats = await stepStats(rejectRun.runId);
    check(rejectStats.get('appr:FAILED') === 1, `approval 落 FAILED trace（${rejectStats.get('appr:FAILED')}）`);
    check((rejectStats.get('r2:SUCCESS') ?? 0) === 0, '拒绝后没有执行下游节点');

    const [rejectRunRow] = await db
      .select({ status: aiWorkflowRuns.status, errorMessage: aiWorkflowRuns.errorMessage })
      .from(aiWorkflowRuns)
      .where(eq(aiWorkflowRuns.id, rejectRun.runId));
    check(rejectRunRow?.status === 'FAILED', `库里 run=FAILED（${rejectRunRow?.status}）`);
    check(String(rejectRunRow?.errorMessage ?? '').includes('APPROVAL_REJECTED'), `库里 errorMessage 含 APPROVAL_REJECTED`);

    // ---------- 5. 超时（reject） ----------
    section('5. 超时策略 reject：EXPIRED → 批准被拒 → 续跑 FAILED(APPROVAL_TIMEOUT)');
    const toutRejectWf = await createPublishedWorkflow(TEST_KEYS.timeoutReject, {
      approverUserIds: [APPROVER_ID],
      timeoutSeconds: 1,
      onTimeout: 'reject',
      prompt: '超时测试（reject）',
      summarySource: 'upstream',
    });
    workflowIds.push(toutRejectWf.workflowId);
    const toutRejectRun = await runWorkflow({ workflowKey: TEST_KEYS.timeoutReject, userId: REQUESTER_ID, input: { x: 1 } });
    createdRunIds.push(toutRejectRun.runId);
    const [toutApproval] = await db
      .select({ id: aiWorkflowApprovals.id })
      .from(aiWorkflowApprovals)
      .where(and(eq(aiWorkflowApprovals.runId, toutRejectRun.runId), eq(aiWorkflowApprovals.nodeKey, 'appr')))
      .limit(1);
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const expiredDetail = await getJson(`/api/v1/ai-workflows/approvals/${toutApproval.id}`, approverToken);
    check(expiredDetail.json?.data?.status === 'EXPIRED', `超时后待办物化为 EXPIRED（实际 ${expiredDetail.json?.data?.status}）`);
    check(expiredDetail.json?.data?.decidable === false, 'EXPIRED 待办 decidable=false');
    const approveExpired = await postJson(`/api/v1/ai-workflows/approvals/${toutApproval.id}/approve`, approverToken, {});
    check(approveExpired.json?.code === 2001 && String(approveExpired.json?.message).includes('APPROVAL_EXPIRED'), `超时后批准被拒（code=${approveExpired.json?.code}）`, approveExpired.json);

    const toutResume = await postJson(`/api/v1/ai-workflows/runs/${toutRejectRun.runId}/resume`, approverToken, {});
    check(toutResume.json?.code === 0, `续跑接口调用成功（code=${toutResume.json?.code}）`, toutResume.json);
    check(toutResume.json?.data?.status === 'FAILED', `超时拒绝后 run=FAILED（实际 ${toutResume.json?.data?.status}）`);
    check(String(toutResume.json?.data?.errorMessage ?? '').includes('APPROVAL_TIMEOUT'), `错误信息含 APPROVAL_TIMEOUT（${toutResume.json?.data?.errorMessage}）`);

    // ---------- 6. 超时（continue） ----------
    section('6. 超时策略 continue：超时后续跑继续到 SUCCESS');
    const toutContinueWf = await createPublishedWorkflow(TEST_KEYS.timeoutContinue, {
      approverUserIds: [APPROVER_ID],
      timeoutSeconds: 1,
      onTimeout: 'continue',
      prompt: '超时测试（continue）',
      summarySource: 'upstream',
    });
    workflowIds.push(toutContinueWf.workflowId);
    const toutContinueRun = await runWorkflow({ workflowKey: TEST_KEYS.timeoutContinue, userId: REQUESTER_ID, input: { x: 2 } });
    createdRunIds.push(toutContinueRun.runId);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const continueResume = await postJson(`/api/v1/ai-workflows/runs/${toutContinueRun.runId}/resume`, approverToken, {});
    check(continueResume.json?.data?.status === 'SUCCESS', `超时 continue 后续跑 SUCCESS（实际 ${continueResume.json?.data?.status}）`, continueResume.json);
    const continueStats = await stepStats(toutContinueRun.runId);
    check(continueStats.get('appr:SUCCESS') === 1, `continue 也落 SUCCESS trace（${continueStats.get('appr:SUCCESS')}）`);

    // ---------- 7. 门禁 ----------
    section('7. 只读工具门禁不受影响');
    check(gate.ok, `启动门禁通过：登记 ${registryStatus.handlerKeys.length} 条，异常 ${gate.offending.length} 条`);
    const toolsCount = await db.select({ c: sql<number>`count(*)` }).from(sql`ai_tools`);
    check(Number(toolsCount[0]?.c ?? 0) === 12, `ai_tools 仍 12 条（实际 ${toolsCount[0]?.c}）`);
  } finally {
    // ---------- 清理 ----------
    section('8. 清理测试数据并恢复灰度');
    await updateWorkflowConfig('ai_workflow_enabled', 'false');
    await updateWorkflowConfig('ai_workflow_rollout_user_ids', '');
    await updateWorkflowConfig('ai_workflow_stock_eval_v1_enabled', 'false');

    if (createdRunIds.length) {
      await db.delete(aiWorkflowApprovals).where(inArray(aiWorkflowApprovals.runId, createdRunIds));
      await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, createdRunIds));
    }
    for (const workflowId of workflowIds) {
      const versions = await db
        .select({ id: aiWorkflowVersions.id })
        .from(aiWorkflowVersions)
        .where(eq(aiWorkflowVersions.workflowId, workflowId));
      for (const version of versions) {
        await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, Number(version.id)));
      }
      await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, workflowId));
      await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.workflowId, workflowId));
      await db.delete(aiWorkflows).where(eq(aiWorkflows.id, workflowId));
    }
    if (outsiderUserId) {
      await db.delete(users).where(eq(users.id, outsiderUserId));
    }

    const grayAfter = await db
      .select({ key: sysConfigs.configKey, value: sysConfigs.configValue })
      .from(sysConfigs)
      .where(sql`${sysConfigs.configKey} in ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_stock_eval_v1_enabled')`);
    const grayMap = new Map(grayAfter.map((row) => [row.key, row.value]));
    check(grayMap.get('ai_workflow_enabled') === 'false', `ai_workflow_enabled=false（${grayMap.get('ai_workflow_enabled')}）`);
    check((grayMap.get('ai_workflow_rollout_user_ids') ?? '') === '', `rollout_user_ids 为空（${grayMap.get('ai_workflow_rollout_user_ids')}）`);
    check(grayMap.get('ai_workflow_stock_eval_v1_enabled') === 'false', `stock_eval_v1_enabled=false（${grayMap.get('ai_workflow_stock_eval_v1_enabled')}）`);
    const leftovers = await db
      .select({ c: sql<number>`count(*)` })
      .from(aiWorkflowApprovals)
      .where(inArray(aiWorkflowApprovals.workflowKey, Object.values(TEST_KEYS)));
    check(Number(leftovers[0]?.c ?? 0) === 0, `测试待办已清理（剩余 ${leftovers[0]?.c}）`);

    console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
    if (failed > 0) process.exitCode = 1;
    // 脚本型实测：显式退出，避免 DB 连接池拖住进程
    process.exit(failed > 0 ? 1 : 0);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
