import 'dotenv/config';
import { createHash } from 'node:crypto';
import { asc, eq, inArray } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { generateUuid } from '../src/utils/uuid.js';
import {
  aiWorkflows,
  aiWorkflowVersions,
  aiWorkflowNodes,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  sysConfigs,
} from '../src/db/schema.js';
import { aiWorkflowRunService } from '../src/services/aiWorkflowRun.service.js';
import { aiModeService } from '../src/modules/data-analysis/providers/aiMode.provider.js';
import { hotspotService } from '../src/services/hotspot.service.js';
import { initToolHandlerRegistry } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { RULE_HANDLERS } from '../src/modules/ai-workflow/handlers/rule.handlers.js';
import { loadEngineConfig, runWorkflow, resumeWorkflowRun, cancelWorkflowRun } from '../src/modules/ai-workflow/engine.js';
import { interruptStaleRuns } from '../src/modules/ai-workflow/runRegistry.js';
import type { WorkflowDefinition } from '../src/modules/ai-workflow/types.js';

/**
 * B3 顺序执行器冒烟测试
 *
 * 覆盖：配置读取 / 未知节点类型拒绝 / 正常跑通 / 超时 / 重试两条 trace /
 *       成环 20 步截断 / 重启置 INTERRUPTED / 续跑跳过已成功节点 /
 *       tool 节点走 B2 白名单拒绝且底层调用 0 / LLM 节点与 LLM 上限 / 取消 / trace 字段完整。
 *
 * 所有测试数据用 __smoke__ 前缀的 workflow_key，结束后按 workflowId 级联清理，不进生产 seed。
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

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildError(message: string): Error {
  const error: any = new Error(message);
  error.code = 2001;
  error.errorCode = 'SMOKE_FORCED_FAIL';
  return error;
}

interface CreatedWorkflow {
  workflowId: number;
  versionId: number;
  workflowKey: string;
}

async function createWorkflow(tag: string, definition: WorkflowDefinition): Promise<CreatedWorkflow> {
  const db = getDb();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}${passed}`;
  const workflowKey = `__smoke__/${tag}_${suffix}`.slice(0, 64);
  const definitionText = JSON.stringify(definition);
  const definitionHash = createHash('sha256').update(definitionText).digest('hex');

  const [workflowInsert]: any = await db.insert(aiWorkflows).values({
    uuid: generateUuid(),
    workflowKey,
    workflowName: `SMOKE ${tag}`,
    description: `B3 smoke ${tag}`,
    bizScene: 'SMOKE',
    status: 'PUBLISHED',
    enabled: true,
    createdBy: 1,
  } as any).$returningId();
  const workflowId = Number(workflowInsert.id);

  const [versionInsert]: any = await db.insert(aiWorkflowVersions).values({
    uuid: generateUuid(),
    workflowId,
    versionNo: 1,
    definition: definition as any,
    definitionHash,
    status: 'PUBLISHED',
    publishedAt: new Date(),
    publishedBy: 1,
    remark: 'B3 smoke',
  } as any).$returningId();
  const versionId = Number(versionInsert.id);

  for (const node of definition.nodes) {
    const next = definition.edges.find((edge) => edge.from === node.nodeKey)?.to ?? null;
    await db.insert(aiWorkflowNodes).values({
      uuid: generateUuid(),
      versionId,
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      nodeName: node.nodeName || node.nodeKey,
      handlerKey: node.handlerKey ?? null,
      seq: node.seq ?? 0,
      config: (node.config ?? null) as any,
      timeoutMs: node.timeoutMs ?? null,
      maxRetry: node.maxRetry ?? null,
      nextNodeKey: next,
    } as any);
  }

  await db.update(aiWorkflows)
    .set({ currentVersionId: versionId, status: 'PUBLISHED', enabled: true } as any)
    .where(eq(aiWorkflows.id, workflowId));

  return { workflowId, versionId, workflowKey };
}

async function fetchSteps(runId: number) {
  const db = getDb();
  return db.select().from(aiWorkflowStepRuns)
    .where(eq(aiWorkflowStepRuns.runId, runId))
    .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
}

async function countRunsOfWorkflow(workflowId: number): Promise<number> {
  const db = getDb();
  const rows = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, workflowId));
  return rows.length;
}

async function latestRunId(workflowId: number): Promise<number | null> {
  const db = getDb();
  const rows = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.workflowId, workflowId))
    .orderBy(asc(aiWorkflowRuns.id));
  return rows.length ? Number(rows[rows.length - 1].id) : null;
}

async function cleanupWorkflow(item: CreatedWorkflow) {
  const db = getDb();
  const runs = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, item.workflowId));
  const runIds = runs.map((row) => Number(row.id));
  if (runIds.length) {
    await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, runIds));
    await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, runIds));
  }
  await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, item.versionId));
  await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.id, item.versionId));
  await db.delete(aiWorkflows).where(eq(aiWorkflows.id, item.workflowId));
}

async function main() {
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  check(gate.ok, `工具注册门禁通过（登记 ${gate.total} 条，异常 ${gate.offending.length} 条）`, gate.offending);

  const created: CreatedWorkflow[] = [];
  const injectedKeys = ['smoke_slow', 'smoke_flaky', 'smoke_a', 'smoke_b', 'smoke_c', 'smoke_sleep'];
  const state = {
    flakyCalls: 0,
    aCalls: 0,
    bCalls: 0,
    cCalls: 0,
    cFail: true,
    runCalls: [] as Array<{ modeId: number; dto: any }>,
  };

  RULE_HANDLERS.smoke_slow = async () => {
    await sleep(300);
    return { output: { slow: true } };
  };
  RULE_HANDLERS.smoke_flaky = async () => {
    state.flakyCalls += 1;
    if (state.flakyCalls === 1) throw buildError('第一次故意失败，用于验证重试');
    return { output: { flakyOk: true, attempt: state.flakyCalls } };
  };
  RULE_HANDLERS.smoke_a = async () => {
    state.aCalls += 1;
    return { output: { a: state.aCalls } };
  };
  RULE_HANDLERS.smoke_b = async () => {
    state.bCalls += 1;
    return { output: { b: state.bCalls } };
  };
  RULE_HANDLERS.smoke_c = async () => {
    state.cCalls += 1;
    if (state.cFail) throw buildError('c 节点第一次故意失败，用于验证续跑');
    return { output: { c: state.cCalls } };
  };
  RULE_HANDLERS.smoke_sleep = async () => {
    await sleep(800);
    return { output: { slept: true } };
  };

  const originalAiRun = (aiModeService as any).run;
  const originalHotspot = (hotspotService as any).getLatestWeeklyAnalysisRun;
  const db = getDb();
  const llmLimitRow = await db.select().from(sysConfigs).where(eq(sysConfigs.configKey, 'ai_workflow_max_llm_calls')).limit(1);
  const originalLlmLimit = llmLimitRow[0]?.configValue ?? '4';
  let hotspotCalls = 0;

  try {
    // ---------- 1. 引擎配置 ----------
    section('1. 引擎配置读取（sys_configs 8 项）');
    const config = await loadEngineConfig();
    // 不把「开关必须为 false」写死：该用例验证的是「配置读通」，不是生产开关状态。
    // 期望值直接取库里的现值，避免环境已全量开启时误报；缺行时仍按默认 false 断言。
    const enabledRow = await db.select().from(sysConfigs).where(eq(sysConfigs.configKey, 'ai_workflow_enabled')).limit(1);
    const expectedEnabled = String(enabledRow[0]?.configValue ?? 'false').trim() === 'true';
    check(config.enabled === expectedEnabled, `ai_workflow_enabled 与库现值一致（库=${expectedEnabled}, 读取=${config.enabled}）`);
    check(config.nodeTimeoutMs === 60000, `ai_workflow_node_timeout_ms=60000（实际 ${config.nodeTimeoutMs}）`);
    check(config.nodeMaxRetry === 1, `ai_workflow_node_max_retry=1（实际 ${config.nodeMaxRetry}）`);
    check(config.maxSteps === 20, `ai_workflow_max_steps=20（实际 ${config.maxSteps}）`);
    check(config.maxLlmCalls === 4, `ai_workflow_max_llm_calls=4（实际 ${config.maxLlmCalls}）`);
    check(config.fallbackPolicy === 'legacy_on_error', `ai_workflow_fallback_policy=legacy_on_error（实际 ${config.fallbackPolicy}）`);

    // ---------- 2. 未知节点类型 ----------
    section('2. 未知节点类型拒绝（P0 闭集）');
    const unknownWf = await createWorkflow('unknown_type', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'retrieve', nodeType: 'retrieve', seq: 2 },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'retrieve' }, { from: 'retrieve', to: 'end' }],
    });
    created.push(unknownWf);
    const runsBefore = await countRunsOfWorkflow(unknownWf.workflowId);
    let unknownError: any = null;
    try {
      await runWorkflow({ workflowKey: unknownWf.workflowKey, userId: 1 });
    } catch (error: any) {
      unknownError = error;
    }
    check(unknownError !== null, '未知节点类型抛出异常（未静默跳过）');
    check(unknownError?.code === 2001 && unknownError?.errorCode === 'UNKNOWN_NODE_TYPE', `错误码 2001 / UNKNOWN_NODE_TYPE（实际 ${unknownError?.code}/${unknownError?.errorCode}）`, { message: unknownError?.message });
    check(await countRunsOfWorkflow(unknownWf.workflowId) === runsBefore, '定义校验失败时不产生 run 记录');

    // ---------- 3. 正常跑通 ----------
    section('3. 正常跑通（start → rule → validate → rule → end）');
    const happyWf = await createWorkflow('happy', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'noop', nodeType: 'rule', handlerKey: 'noop', seq: 2 },
        { nodeKey: 'validate', nodeType: 'validate', seq: 3, config: { requiredKeys: ['ok'] } },
        { nodeKey: 'digest', nodeType: 'rule', handlerKey: 'digest', seq: 4 },
        { nodeKey: 'end', nodeType: 'end', seq: 5 },
      ],
      edges: [
        { from: 'start', to: 'noop' },
        { from: 'noop', to: 'validate' },
        { from: 'validate', to: 'digest' },
        { from: 'digest', to: 'end' },
      ],
    });
    created.push(happyWf);
    const happy = await runWorkflow({ workflowKey: happyWf.workflowKey, userId: 1, input: { keyword: '600519' } });
    check(happy.status === 'SUCCESS', `run 状态 SUCCESS（实际 ${happy.status}）`);
    check(happy.totalSteps === 5, `total_steps=5（实际 ${happy.totalSteps}）`);
    check(happy.errorCode === null, `error_code=null（实际 ${happy.errorCode}）`);
    check(happy.fallbackRequired === false, '成功执行不标记回落');
    const happyRun = await aiWorkflowRunService.getRunById(happy.runId);
    check(happyRun?.status === 'SUCCESS' && happyRun?.currentNodeKey === null, 'run 主表 SUCCESS 且 currentNodeKey 已清空');
    check(happyRun?.totalSteps === 5, `run 主表 total_steps=5（实际 ${happyRun?.totalSteps}）`);

    const happySteps = await fetchSteps(happy.runId);
    check(happySteps.length === 5, `step trace 5 条（实际 ${happySteps.length}）`);
    const happyKeys = happySteps.map((step) => step.nodeKey).join(',');
    check(happyKeys === 'start,noop,validate,digest,end', `trace 顺序正确（实际 ${happyKeys}）`);
    check(happySteps.every((step) => step.status === 'SUCCESS'), '5 条 trace 全部 SUCCESS');
    check(happySteps.every((step) => Number(step.attemptNo) === 1), '无重试时 attempt_no 全为 1');
    check(happySteps.every((step, index) => Number(step.seq) === index + 1), 'seq 从 1 连续递增');

    // ---------- 4. trace 字段完整性 ----------
    section('4. step trace 字段完整性');
    const probe = happySteps.find((step) => step.nodeKey === 'digest')!;
    check(!!probe.nodeKey && !!probe.nodeType && !!probe.handlerKey, 'node_key / node_type / handler_key 完整', { nodeKey: probe.nodeKey, nodeType: probe.nodeType, handlerKey: probe.handlerKey });
    check(probe.status === 'SUCCESS' && Number(probe.attemptNo) >= 1, 'status / attempt_no 完整');
    check(Number(probe.durationMs) >= 0, `duration_ms 为数值（实际 ${probe.durationMs}）`);
    check(!!probe.inputJson && !!probe.outputJson, 'input_json / output_json 已落库');
    check(!!probe.inputSummary && !!probe.outputSummary, 'input_summary / output_summary 已落库');
    check(probe.inputSummary!.length <= 500 && probe.outputSummary!.length <= 500, 'summary 截断 ≤500');
    // 时间列由自定义类型 localDateTime 写入，读回可能是 Date 也可能是 DATETIME 字符串
    // （取决于驱动映射），这里只断言「已落库且非空」，不锁死运行时类型。
    const hasTimestamp = (value: unknown): boolean =>
      value instanceof Date ? !Number.isNaN(value.getTime()) : typeof value === 'string' && value.length > 0;
    check(
      hasTimestamp(probe.startedAt) && hasTimestamp(probe.finishedAt),
      'started_at / finished_at 已落库',
      { startedAt: probe.startedAt, finishedAt: probe.finishedAt },
    );
    const validateStep = happySteps.find((step) => step.nodeKey === 'validate')!;
    check(JSON.parse(validateStep.outputJson as string)?.valid === true, 'validate 节点 output_json 记录校验结果', validateStep.outputJson);

    // ---------- 5. 超时 ----------
    section('5. 节点超时（timeout_ms 收紧到 80ms，handler 睡 300ms）');
    const timeoutWf = await createWorkflow('timeout', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'slow', nodeType: 'rule', handlerKey: 'smoke_slow', seq: 2, timeoutMs: 80, maxRetry: 0 },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'slow' }, { from: 'slow', to: 'end' }],
    });
    created.push(timeoutWf);
    const timeoutRun = await runWorkflow({ workflowKey: timeoutWf.workflowKey, userId: 1 });
    check(timeoutRun.status === 'FAILED', `超时 run 状态 FAILED（实际 ${timeoutRun.status}）`);
    check(timeoutRun.errorCode === 2001, `超时 error_code=2001（实际 ${timeoutRun.errorCode}）`);
    check(String(timeoutRun.errorMessage || '').includes('节点超时'), 'error_message 含「节点超时」', timeoutRun.errorMessage);
    check(timeoutRun.fallbackRequired === true, 'fallback_policy=legacy_on_error → 标记需回落旧路径');
    check(timeoutRun.totalSteps === 2, `失败节点也计入步数（实际 ${timeoutRun.totalSteps}）`);
    check(timeoutRun.durationMs >= 60 && timeoutRun.durationMs < 300, `超时耗时落在 80ms 附近（实际 ${timeoutRun.durationMs}ms）`);
    const timeoutSteps = await fetchSteps(timeoutRun.runId);
    check(timeoutSteps.length === 2, `trace 2 条（start + slow；end 未执行，实际 ${timeoutSteps.length}）`);
    const slowStep = timeoutSteps.find((step) => step.nodeKey === 'slow');
    check(slowStep?.status === 'FAILED', 'slow 节点 trace=FAILED');
    check(String(slowStep?.errorMessage || '').includes('NODE_TIMEOUT'), 'slow trace 记录 NODE_TIMEOUT', slowStep?.errorMessage);
    const timeoutRunRow = await aiWorkflowRunService.getRunById(timeoutRun.runId);
    check(timeoutRunRow?.currentNodeKey === 'slow', `断点 currentNodeKey=slow（实际 ${timeoutRunRow?.currentNodeKey}）`);

    // ---------- 6. 重试两条 trace ----------
    section('6. 重试：max_retry=1（取全局默认），首次失败第二次成功');
    const retryWf = await createWorkflow('retry', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'flaky', nodeType: 'rule', handlerKey: 'smoke_flaky', seq: 2 },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'flaky' }, { from: 'flaky', to: 'end' }],
    });
    created.push(retryWf);
    const retryRun = await runWorkflow({ workflowKey: retryWf.workflowKey, userId: 1 });
    check(retryRun.status === 'SUCCESS', `重试后 run=SUCCESS（实际 ${retryRun.status}）`);
    check(retryRun.totalSteps === 3, `重试不重复计步 total_steps=3（实际 ${retryRun.totalSteps}）`);
    const retrySteps = await fetchSteps(retryRun.runId);
    check(retrySteps.length === 4, `trace 4 条（start + flaky×2 + end，实际 ${retrySteps.length}）`);
    const flakySteps = retrySteps.filter((step) => step.nodeKey === 'flaky');
    check(flakySteps.length === 2, `flaky 有 2 条 trace（实际 ${flakySteps.length}）`);
    check(Number(flakySteps[0]?.attemptNo) === 1 && flakySteps[0]?.status === 'FAILED', '第 1 次 attempt_no=1 / FAILED', flakySteps[0]?.status);
    check(Number(flakySteps[1]?.attemptNo) === 2 && flakySteps[1]?.status === 'SUCCESS', '第 2 次 attempt_no=2 / SUCCESS', flakySteps[1]?.status);
    check(flakySteps[0]?.errorMessage?.includes('SMOKE_FORCED_FAIL') === true, '首次失败原因已落 trace', flakySteps[0]?.errorMessage);

    // ---------- 7. 成环 20 步截断 ----------
    section('7. 成环：start→a→b→a，20 步内被截断');
    const cycleWf = await createWorkflow('cycle', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'a', nodeType: 'rule', handlerKey: 'noop', seq: 2 },
        { nodeKey: 'b', nodeType: 'rule', handlerKey: 'noop', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'a' }, { from: 'a', to: 'b' }, { from: 'b', to: 'a' }],
    });
    created.push(cycleWf);
    const cycleStarted = Date.now();
    const cycleRun = await runWorkflow({ workflowKey: cycleWf.workflowKey, userId: 1 });
    const cycleElapsed = Date.now() - cycleStarted;
    check(cycleRun.status === 'FAILED', `成环 run=FAILED（实际 ${cycleRun.status}）`);
    check(cycleRun.errorCode === 2001, `成环 error_code=2001（实际 ${cycleRun.errorCode}）`);
    check(String(cycleRun.errorMessage || '').includes('超过最大步数'), 'error_message 含「超过最大步数」', cycleRun.errorMessage);
    check(cycleRun.totalSteps === 20, `第 20 步即停（实际 ${cycleRun.totalSteps}）`);
    check(cycleRun.cycleDetected === true, 'outcome 标记 cycleDetected=true');
    check(cycleElapsed < 5000, `未死循环（耗时 ${cycleElapsed}ms）`);
    const cycleSteps = await fetchSteps(cycleRun.runId);
    check(cycleSteps.length === 20, `trace 恰好 20 条（实际 ${cycleSteps.length}）`);
    check(cycleSteps[19]?.nodeKey === 'a' && cycleSteps[0]?.nodeKey === 'start', `第 1/20 条 trace 为 start/a（实际 ${cycleSteps[0]?.nodeKey}/${cycleSteps[19]?.nodeKey}）`);

    // ---------- 8. 重启置 INTERRUPTED ----------
    section('8. 重启兜底：遗留 RUNNING → INTERRUPTED');
    const staleWorkflow = await createWorkflow('stale', {
      nodes: [{ nodeKey: 'start', nodeType: 'start', seq: 1 }, { nodeKey: 'end', nodeType: 'end', seq: 2 }],
      edges: [{ from: 'start', to: 'end' }],
    });
    created.push(staleWorkflow);
    const staleRun = await aiWorkflowRunService.createRun({
      workflowId: staleWorkflow.workflowId,
      versionId: staleWorkflow.versionId,
      userId: 1,
    });
    await aiWorkflowRunService.markRunning(staleRun.runId, 'start');
    const interruptedCount = await interruptStaleRuns();
    check(interruptedCount >= 1, `至少 1 条 RUNNING 被置 INTERRUPTED（实际 ${interruptedCount}）`);
    const staleRow = await aiWorkflowRunService.getRunById(staleRun.runId);
    check(staleRow?.status === 'INTERRUPTED', `遗留 run 状态 INTERRUPTED（实际 ${staleRow?.status}）`);
    check(String(staleRow?.errorMessage || '').includes('服务重启'), 'error_message 记录重启原因', staleRow?.errorMessage);
    const secondInterrupt = await interruptStaleRuns();
    check(secondInterrupt === 0, `重复执行幂等（第二次影响 ${secondInterrupt} 条）`);

    // ---------- 9. 续跑跳过已成功节点 ----------
    section('9. 续跑：失败后从第一个未完成节点继续，已 SUCCESS 节点不重跑');
    const resumeWf = await createWorkflow('resume', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'a', nodeType: 'rule', handlerKey: 'smoke_a', seq: 2 },
        { nodeKey: 'b', nodeType: 'rule', handlerKey: 'smoke_b', seq: 3 },
        { nodeKey: 'c', nodeType: 'rule', handlerKey: 'smoke_c', seq: 4, maxRetry: 0 },
        { nodeKey: 'end', nodeType: 'end', seq: 5 },
      ],
      edges: [
        { from: 'start', to: 'a' },
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
        { from: 'c', to: 'end' },
      ],
    });
    created.push(resumeWf);
    const firstRun = await runWorkflow({ workflowKey: resumeWf.workflowKey, userId: 1, input: { seed: 'resume' } });
    check(firstRun.status === 'FAILED', `首次执行在 c 失败（实际 ${firstRun.status}）`);
    check(state.aCalls === 1 && state.bCalls === 1 && state.cCalls === 1, `a/b/c 各执行 1 次（实际 ${state.aCalls}/${state.bCalls}/${state.cCalls}）`);
    const firstRunRow = await aiWorkflowRunService.getRunById(firstRun.runId);
    check(firstRunRow?.currentNodeKey === 'c', `断点 currentNodeKey=c（实际 ${firstRunRow?.currentNodeKey}）`);
    const firstRunSteps = await fetchSteps(firstRun.runId);
    check(firstRunSteps.length === 4, `首次 trace 4 条（start+a+b+c，实际 ${firstRunSteps.length}）`);

    state.cFail = false;
    const resumed = await resumeWorkflowRun(firstRun.runId);
    check(resumed.status === 'SUCCESS', `续跑后 run=SUCCESS（实际 ${resumed.status}）`);
    check(resumed.errorCode === null, `续跑后 error_code 清空（实际 ${resumed.errorCode}）`);
    check(state.aCalls === 1 && state.bCalls === 1, `a/b 未被重跑（实际 ${state.aCalls}/${state.bCalls}）`);
    check(state.cCalls === 2, `c 重跑 1 次（实际总调用 ${state.cCalls}）`);
    const resumedSteps = await fetchSteps(firstRun.runId);
    const countByNode = (nodeKey: string) => resumedSteps.filter((step) => step.nodeKey === nodeKey).length;
    check(countByNode('a') === 1 && countByNode('b') === 1, `a/b trace 仍各 1 条（实际 ${countByNode('a')}/${countByNode('b')}）`);
    check(countByNode('c') === 2, `c trace 2 条（1 FAILED + 1 SUCCESS，实际 ${countByNode('c')}）`);
    check(countByNode('end') === 1, `end 仅续跑时执行 1 次（实际 ${countByNode('end')}）`);
    const resumedRow = await aiWorkflowRunService.getRunById(firstRun.runId);
    check(resumedRow?.status === 'SUCCESS' && resumedRow?.currentNodeKey === null, '续跑后 run 主表 SUCCESS 且断点清空');

    // ---------- 10. tool 节点走 B2 白名单拒绝 ----------
    section('10. tool 节点：白名单外工具拒绝，底层 service 调用 0');
    (hotspotService as any).getLatestWeeklyAnalysisRun = async (...args: any[]) => {
      hotspotCalls += 1;
      return originalHotspot.apply(hotspotService, args as any);
    };
    const toolWf = await createWorkflow('tool_denied', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'tool', nodeType: 'tool', handlerKey: 'hotspot.latestWeekly', seq: 2, maxRetry: 0, config: { params: {} } },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'tool' }, { from: 'tool', to: 'end' }],
    });
    created.push(toolWf);
    const toolRun = await runWorkflow({ workflowKey: toolWf.workflowKey, userId: 1 });
    check(toolRun.status === 'FAILED', `未开放工具 run=FAILED（实际 ${toolRun.status}）`);
    check(toolRun.errorCode === 2001, `错误码 2001（实际 ${toolRun.errorCode}）`);
    check(String(toolRun.errorMessage || '').includes('TOOL_NOT_ALLOWED'), 'error_message 含 TOOL_NOT_ALLOWED', toolRun.errorMessage);
    check(hotspotCalls === 0, `底层 hotspotService 调用次数=0（实际 ${hotspotCalls}）`);
    check(toolRun.toolCalls === 0, 'tool_calls 计数为 0（未真正调用）');
    const toolSteps = await fetchSteps(toolRun.runId);
    const toolStep = toolSteps.find((step) => step.nodeKey === 'tool');
    check(toolStep?.status === 'FAILED' && toolStep?.nodeType === 'tool', 'tool 节点 trace=FAILED');
    check(String(toolStep?.errorMessage || '').includes('TOOL_NOT_ALLOWED'), 'trace 记录 TOOL_NOT_ALLOWED', toolStep?.errorMessage);

    // ---------- 11. LLM 节点上限 ----------
    section('11. LLM 节点：复用 aiModeService.run；max_llm_calls 上限生效');
    await db.update(sysConfigs).set({ configValue: '1' } as any).where(eq(sysConfigs.configKey, 'ai_workflow_max_llm_calls'));
    (aiModeService as any).run = async (modeId: number, dto: any) => {
      state.runCalls.push({ modeId, dto });
      return {
        run: { id: 900001, status: 'success', promptTokens: 11, completionTokens: 22, costYuan: '0.000123', durationMs: 5 },
        parseStatus: 'success',
        parseResult: { answer: 'ok' },
        responseLog: '{"answer":"ok"}',
        errorMessage: null,
      };
    };
    const llmLimitWf = await createWorkflow('llm_limit', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'llm1', nodeType: 'llm', seq: 2, config: { modeId: 1, modelId: 1, temperature: 0.3, input: 'smoke' } },
        { nodeKey: 'llm2', nodeType: 'llm', seq: 3, config: { modeId: 1, modelId: 1, input: 'smoke2' } },
        { nodeKey: 'end', nodeType: 'end', seq: 4 },
      ],
      edges: [
        { from: 'start', to: 'llm1' },
        { from: 'llm1', to: 'llm2' },
        { from: 'llm2', to: 'end' },
      ],
    });
    created.push(llmLimitWf);
    // 配额口径（B0-1）：max_llm_calls 与运行时闸门都按「节点尝试次数」计，不再乘多角色调用系数 K。
    // 2 个主链 llm 节点 = 2 次尝试 > 上限 1 → 开跑前拒绝，0 次调用。
    const preflightRun = await runWorkflow({ workflowKey: llmLimitWf.workflowKey, userId: 1 });
    check(preflightRun.status === 'FAILED', `预检不足 run=FAILED（实际 ${preflightRun.status}）`);
    check(String(preflightRun.errorMessage || '').includes('QUOTA_PREFLIGHT_EXCEEDED'), 'error_message 含 QUOTA_PREFLIGHT_EXCEEDED', preflightRun.errorMessage);
    check(
      String(preflightRun.errorMessage || '').includes('节点尝试 2 次'),
      '预检按节点尝试次数推算（期望 2 次 = 2 个 llm 节点，不乘 K）',
      preflightRun.errorMessage,
    );
    check(preflightRun.llmCalls === 0 && state.runCalls.length === 0, `预检不足 0 次调用（实际 llm_calls=${preflightRun.llmCalls}, calls=${state.runCalls.length}）`);
    check(preflightRun.fallbackBlocked === 'quota_preflight', `fallbackBlocked=quota_preflight（实际 ${preflightRun.fallbackBlocked}）`);
    const preflightSteps = await fetchSteps(preflightRun.runId);
    check(preflightSteps.length === 0, `预检不足无节点 trace（实际 ${preflightSteps.length}）`);

    // 调用方传「真实调用数」（多角色 9 次）不再导致误拦：单节点尝试 1 次 ≤ 上限 1 → 放行并成功
    const llmSingleWf = await createWorkflow('llm_single_k9', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'llm1', nodeType: 'llm', seq: 2, config: { modeId: 1, modelId: 1, temperature: 0.3, input: 'smoke' } },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [
        { from: 'start', to: 'llm1' },
        { from: 'llm1', to: 'end' },
      ],
    });
    created.push(llmSingleWf);
    const singleRun = await runWorkflow({ workflowKey: llmSingleWf.workflowKey, userId: 1, expectedLlmCalls: 9 });
    check(singleRun.status === 'SUCCESS', `真实调用 9 次不再误拦，单节点跑通（实际 ${singleRun.status}）`, singleRun.errorMessage);
    check(singleRun.llmCalls === 1, `llm_calls=1（实际 ${singleRun.llmCalls}）`);
    check(state.runCalls.length === 1, `真实调用只发生 1 次（实际 ${state.runCalls.length}）`);
    check(singleRun.promptTokens === 11 && singleRun.completionTokens === 22, 'token 计数来自 ai_mode_runs', { p: singleRun.promptTokens, c: singleRun.completionTokens });
    check(Math.abs(singleRun.costYuan - 0.000123) < 1e-9, `cost 累计 0.000123（实际 ${singleRun.costYuan}）`);
    check(state.runCalls[0]?.dto?.temperature === 0.3, '温度从节点配置注入（0.3）', state.runCalls[0]?.dto);
    check(state.runCalls[0]?.dto?.modelId === 1 && state.runCalls[0]?.modeId === 1, '模式/模型从节点配置读取');

    // 运行时闸门仍生效：节点 maxRetry=1 + 上限 1，首次失败后的重试在调用前被拦 → MAX_LLM_CALLS
    const llmRetryWf = await createWorkflow('llm_retry_limit', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'llm1', nodeType: 'llm', seq: 2, maxRetry: 1, config: { modeId: 1, modelId: 1, input: 'smoke' } },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [
        { from: 'start', to: 'llm1' },
        { from: 'llm1', to: 'end' },
      ],
    });
    created.push(llmRetryWf);
    let failFirstLlmAttempt = true;
    (aiModeService as any).run = async (modeId: number, dto: any) => {
      if (failFirstLlmAttempt) {
        failFirstLlmAttempt = false;
        throw buildError('llm 首次调用失败');
      }
      return {
        run: { id: 900001, status: 'success', promptTokens: 11, completionTokens: 22, costYuan: '0.000123', durationMs: 5 },
        parseStatus: 'success',
        parseResult: { answer: 'ok' },
        responseLog: '{"answer":"ok"}',
        errorMessage: null,
      };
    };
    const retryLimitRun = await runWorkflow({ workflowKey: llmRetryWf.workflowKey, userId: 1 });
    check(retryLimitRun.status === 'FAILED', `重试被配额拦住 run=FAILED（实际 ${retryLimitRun.status}）`);
    check(String(retryLimitRun.errorMessage || '').includes('MAX_LLM_CALLS_EXCEEDED'), 'error_message 含 MAX_LLM_CALLS_EXCEEDED', retryLimitRun.errorMessage);
    check(retryLimitRun.llmCalls === 0, `未产生成功调用（实际 llm_calls=${retryLimitRun.llmCalls}）`);

    // 恢复成功 mock，供后续 happy path 使用
    (aiModeService as any).run = async (modeId: number, dto: any) => {
      state.runCalls.push({ modeId, dto });
      return {
        run: { id: 900001, status: 'success', promptTokens: 11, completionTokens: 22, costYuan: '0.000123', durationMs: 5 },
        parseStatus: 'success',
        parseResult: { answer: 'ok' },
        responseLog: '{"answer":"ok"}',
        errorMessage: null,
      };
    };

    // 配额恢复成 2（= 2 个节点尝试）后同一工作流应当跑通
    await db.update(sysConfigs).set({ configValue: '2' } as any).where(eq(sysConfigs.configKey, 'ai_workflow_max_llm_calls'));
    const llmHappyRun = await runWorkflow({ workflowKey: llmLimitWf.workflowKey, userId: 1 });
    check(llmHappyRun.status === 'SUCCESS', `配额恢复 2 后同一工作流跑通（实际 ${llmHappyRun.status}）`);
    check(llmHappyRun.llmCalls === 2, `llm_calls=2（实际 ${llmHappyRun.llmCalls}）`);
    const llmHappySteps = await fetchSteps(llmHappyRun.runId);
    const llm1Step = llmHappySteps.find((step) => step.nodeKey === 'llm1');
    const llm1Output = JSON.parse((llm1Step?.outputJson as string) || '{}');
    check(llm1Output.aiModeRunId === 900001 && llm1Output.parseStatus === 'success', 'llm 节点 output_json 记录 ai_mode_runs 关联与解析状态', llm1Output);
    check(llm1Output.temperature === 0.3, 'llm 节点 output_json 记录温度');

    // ---------- 12. 取消 ----------
    section('12. 取消：AbortController 生效');
    (aiModeService as any).run = originalAiRun;
    const cancelWf = await createWorkflow('cancel', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'sleep', nodeType: 'rule', handlerKey: 'smoke_sleep', seq: 2, timeoutMs: 2000 },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'sleep' }, { from: 'sleep', to: 'end' }],
    });
    created.push(cancelWf);
    const cancelling = runWorkflow({ workflowKey: cancelWf.workflowKey, userId: 1 });
    let cancelAccepted = false;
    for (let index = 0; index < 12 && !cancelAccepted; index += 1) {
      await sleep(50);
      const runId = await latestRunId(cancelWf.workflowId);
      if (runId) cancelAccepted = cancelWorkflowRun(runId);
    }
    const cancelled = await cancelling;
    check(cancelAccepted, '取消请求被接受');
    check(cancelled.status === 'CANCELLED', `run 状态 CANCELLED（实际 ${cancelled.status}）`);
    const cancelledRow = await aiWorkflowRunService.getRunById(cancelled.runId);
    check(cancelledRow?.status === 'CANCELLED', `run 主表 CANCELLED（实际 ${cancelledRow?.status}）`);
  } finally {
    (aiModeService as any).run = originalAiRun;
    (hotspotService as any).getLatestWeeklyAnalysisRun = originalHotspot;
    await db.update(sysConfigs).set({ configValue: originalLlmLimit } as any).where(eq(sysConfigs.configKey, 'ai_workflow_max_llm_calls'));
    for (const key of injectedKeys) delete RULE_HANDLERS[key];
    for (const item of created) {
      try {
        await cleanupWorkflow(item);
      } catch (error: any) {
        console.warn(`  清理失败 ${item.workflowKey}: ${error?.message}`);
      }
    }
  }
}

main()
  .then(() => {
    console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
    // 主动退出：数据库连接池不会自己结束，不退出会让 tsx 进程挂住
    process.exit(failed > 0 ? 1 : 0);
  })
  .catch((error) => {
    console.error('\n冒烟测试异常中止:', error);
    process.exit(1);
  });
