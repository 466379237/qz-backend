import 'dotenv/config';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { generateUuid } from '../src/utils/uuid.js';
import {
  aiWorkflows,
  aiWorkflowVersions,
  aiWorkflowNodes,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  aiWorkflowRunVars,
  aiWorkflowIdempotency,
  stockPool,
} from '../src/db/schema.js';
import { runWorkflow, resumeWorkflowRun } from '../src/modules/ai-workflow/engine.js';
import { RULE_HANDLERS } from '../src/modules/ai-workflow/handlers/rule.handlers.js';
import { aiWorkflowRunService } from '../src/services/aiWorkflowRun.service.js';
import type { WorkflowDefinition } from '../src/modules/ai-workflow/types.js';

/**
 * C-D 真跑补验：幂等 / 影子 / resume（含真实进程 kill）/ PARTIAL
 *
 * 全部使用 cd_* 测试专用 workflow_key，跑完按 workflowId 级联清理；
 * 影子写入目标选业务表 stock_pool，以 stock_code=999999 的行数做「零写入」硬证据。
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

interface CreatedWorkflow { workflowId: number; versionId: number; workflowKey: string; definition: WorkflowDefinition }

async function createWorkflow(name: string, definition: WorkflowDefinition): Promise<CreatedWorkflow> {
  const db = getDb();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const workflowKey = `cd_${name}_${suffix}`.slice(0, 64);
  const definitionHash = createHash('sha256').update(JSON.stringify(definition)).digest('hex');

  const [workflowInsert]: any = await db.insert(aiWorkflows).values({
    uuid: generateUuid(),
    workflowKey,
    workflowName: `C-D ${name}（测试专用）`,
    description: 'C-D 真跑验证，跑完删除',
    bizScene: 'SMOKE',
    status: 'PUBLISHED',
    enabled: false,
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
    remark: 'C-D smoke',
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
    .set({ currentVersionId: versionId, status: 'PUBLISHED' } as any)
    .where(eq(aiWorkflows.id, workflowId));

  return { workflowId, versionId, workflowKey, definition };
}

async function fetchSteps(runId: number) {
  const db = getDb();
  return db.select().from(aiWorkflowStepRuns)
    .where(eq(aiWorkflowStepRuns.runId, runId))
    .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
}

async function tableCounts() {
  const db = getDb();
  const countOf = async (table: any) => Number((await db.select({ id: table.id }).from(table)).length);
  return {
    workflows: await countOf(aiWorkflows),
    versions: await countOf(aiWorkflowVersions),
    nodes: await countOf(aiWorkflowNodes),
    runs: await countOf(aiWorkflowRuns),
    steps: await countOf(aiWorkflowStepRuns),
    runVars: await countOf(aiWorkflowRunVars),
    idempotency: await countOf(aiWorkflowIdempotency),
  };
}

async function cleanup(items: CreatedWorkflow[]): Promise<void> {
  const db = getDb();
  for (const item of items) {
    const runs = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns)
      .where(eq(aiWorkflowRuns.workflowId, item.workflowId));
    const runIds = runs.map((row) => Number(row.id));
    if (runIds.length) {
      await db.delete(aiWorkflowRunVars).where(inArray(aiWorkflowRunVars.runId, runIds));
      await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, runIds));
      await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, runIds));
    }
    await db.delete(aiWorkflowIdempotency).where(eq(aiWorkflowIdempotency.workflowId, item.workflowId));
    await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, item.versionId));
    await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.id, item.versionId));
    await db.delete(aiWorkflows).where(eq(aiWorkflows.id, item.workflowId));
  }
}

/** 简单链式定义：nodes 顺序串联，自动补 start→…→end */
function chainDefinition(
  middle: Array<{ nodeKey: string; nodeType?: string; handlerKey?: string; onError?: string; outputs?: string[]; writeEffect?: boolean; fallbackOutput?: any }>,
): WorkflowDefinition {
  const nodes: any[] = [{ nodeKey: 'start', nodeType: 'start', seq: 1 }];
  const edges: any[] = [{ from: 'start', to: middle[0].nodeKey }];
  middle.forEach((item, index) => {
    nodes.push({
      nodeKey: item.nodeKey,
      nodeType: item.nodeType ?? 'rule',
      handlerKey: item.handlerKey ?? 'noop',
      seq: index + 2,
      onError: item.onError,
      outputs: item.outputs,
      writeEffect: item.writeEffect,
      fallbackOutput: item.fallbackOutput,
    });
    if (index < middle.length - 1) edges.push({ from: item.nodeKey, to: middle[index + 1].nodeKey });
  });
  nodes.push({ nodeKey: 'end', nodeType: 'end', seq: middle.length + 2 });
  edges.push({ from: middle[middle.length - 1].nodeKey, to: 'end' });
  return { nodes, edges, schemaVersion: 2 };
}

async function main() {
  await initDatabase();
  const db = getDb();
  const before = await tableCounts();
  const poolBefore = Number((await db.select({ id: stockPool.id }).from(stockPool).where(eq(stockPool.stockCode, '999999'))).length);
  console.log(`清理前计数：${JSON.stringify(before)}；stock_pool(999999)=${poolBefore}`);

  const created: CreatedWorkflow[] = [];

  // 注入测试 handler：写业务表 / 变量 / 抛错 / 慢节点
  let writeHandlerCalls = 0;
  const writeDemo: any = async () => {
    writeHandlerCalls += 1;
    await db.insert(stockPool).values({
      uuid: generateUuid(),
      userId: 1,
      stockCode: '999999',
      stockName: 'C-D影子测试',
      securityType: 'STOCK',
    } as any);
    return { output: { written: writeHandlerCalls } };
  };
  writeDemo.propose = async (node: any) => ({
    nodeKey: node.nodeKey,
    nodeType: 'rule',
    handlerKey: 'cd_write_demo',
    target: 'stock_pool',
    params: { stockCode: '999999', stockName: 'C-D影子测试' },
    summary: '本来会向 stock_pool 插入 1 行',
  });
  RULE_HANDLERS.cd_write_demo = writeDemo;
  RULE_HANDLERS.cd_setvar = async () => ({ output: { token: 'v-abc123' } });
  RULE_HANDLERS.cd_boom = async () => { throw new Error('CD forced failure for resume'); };
  RULE_HANDLERS.cd_slow = async () => {
    await new Promise((resolve) => setTimeout(resolve, 30000));
    return { output: { slowDone: true } };
  };

  try {
    // ───────────────────────── D3 幂等 ─────────────────────────
    section('D3 幂等：同 idem_key 连触 3 次 / 并发 2 个占键');
    const idemWorkflow = await createWorkflow('idem', chainDefinition([{ nodeKey: 'mid' }]));
    created.push(idemWorkflow);

    const idemKey = `idem_${Date.now()}`;
    const bizKey = `biz_${idemKey}`;
    const calls = [];
    for (let i = 0; i < 3; i++) {
      calls.push(await runWorkflow({ workflowKey: idemWorkflow.workflowKey, userId: 1, input: { i }, idemKey, bizKey }));
    }
    const idemRuns = await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.bizKey, bizKey));
    const idemRows = await db.select().from(aiWorkflowIdempotency).where(eq(aiWorkflowIdempotency.workflowId, idemWorkflow.workflowId));
    console.log(`  3 次触发：runId=${calls.map((item) => item.runId).join(',')}；idempotentReplay=${calls.map((item) => Boolean(item.idempotentReplay)).join(',')}`);
    console.log(`  落库：runs=${idemRuns.length}，idempotency=${idemRows.length}，idem_key=${idemKey}`);
    check(idemRuns.length === 1, `3 次触发只产生 1 条 run（实际 ${idemRuns.length}）`);
    check(calls[1].runId === calls[0].runId && calls[2].runId === calls[0].runId, '第 2/3 次返回既有 runId');
    check(Boolean(calls[1].idempotentReplay) && Boolean(calls[2].idempotentReplay), '第 2/3 次标记 idempotentReplay=true');
    check(idemRows.length === 1 && Number(idemRows[0].runId) === calls[0].runId, 'idempotency 唯一键 1 行且绑定首个 runId');

    const concurrentKey = `concurrent_${Date.now()}`;
    const concurrentBizKey = `biz_${concurrentKey}`;
    const concurrent = await Promise.allSettled([
      runWorkflow({ workflowKey: idemWorkflow.workflowKey, userId: 1, input: { c: 1 }, idemKey: concurrentKey, bizKey: concurrentBizKey }),
      runWorkflow({ workflowKey: idemWorkflow.workflowKey, userId: 1, input: { c: 2 }, idemKey: concurrentKey, bizKey: concurrentBizKey }),
    ]);
    const concurrentRuns = await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.bizKey, concurrentBizKey));
    const concurrentStates = concurrent.map((item) => item.status === 'fulfilled'
      ? `ok(runId=${item.value.runId},replay=${Boolean(item.value.idempotentReplay)})`
      : `rejected(${(item.reason as any)?.errorCode ?? (item.reason as any)?.message})`);
    console.log(`  并发 2 个：${concurrentStates.join(' / ')}；runs=${concurrentRuns.length}`);
    check(concurrentRuns.length === 1, `并发 2 个占键只产生 1 条 run（实际 ${concurrentRuns.length}）`);

    // ───────────────────────── D5 影子 ─────────────────────────
    section('D5 影子：writeEffect 节点零写入 + shadow_blocked + would_write_json');
    const shadowWorkflow = await createWorkflow('shadow', chainDefinition([
      { nodeKey: 'write', handlerKey: 'cd_write_demo', writeEffect: true },
    ]));
    created.push(shadowWorkflow);

    const shadowOutcome = await runWorkflow({
      workflowKey: shadowWorkflow.workflowKey, userId: 1, input: {}, shadowMode: true, bizKey: 'biz_shadow',
    });
    const shadowSteps = await fetchSteps(shadowOutcome.runId);
    const writeStep: any = shadowSteps.find((step) => step.nodeKey === 'write');
    const shadowRun: any = (await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, shadowOutcome.runId)))[0];
    const poolAfterShadow = Number((await db.select({ id: stockPool.id }).from(stockPool).where(eq(stockPool.stockCode, '999999'))).length);
    console.log(`  影子 run=${shadowOutcome.runId} status=${shadowOutcome.status} shadowMode=${shadowRun.shadowMode}`);
    console.log(`  write step：writeEffect=${writeStep?.writeEffect} shadowBlocked=${writeStep?.shadowBlocked} wouldWriteJson=${String(writeStep?.wouldWriteJson).slice(0, 220)}`);
    console.log(`  handler 调用=${writeHandlerCalls}；stock_pool(999999) 行数=${poolAfterShadow}`);
    check(shadowOutcome.status === 'SUCCESS', `影子 run 正常结束（实际 ${shadowOutcome.status}）`);
    check(Boolean(shadowRun.shadowMode), 'run.shadow_mode=1 已落库');
    check(Number(writeStep?.shadowBlocked ?? 0) >= 1, 'step.shadow_blocked 计数 ≥ 1');
    check(String(writeStep?.wouldWriteJson ?? '').includes('stock_pool'), 'would_write_json 记录了目标表 stock_pool');
    check(writeHandlerCalls === 0, `影子模式下写 handler 一次都没执行（实际 ${writeHandlerCalls}）`);
    check(poolAfterShadow === poolBefore, `目标业务表写入行数=0（stock_pool 999999 行数 ${poolBefore}→${poolAfterShadow}）`);

    // 对照：非影子跑一次，证明守卫确实是「影子开关」在起作用
    const controlOutcome = await runWorkflow({ workflowKey: shadowWorkflow.workflowKey, userId: 1, input: {}, bizKey: 'biz_shadow_control' });
    const poolAfterControl = Number((await db.select({ id: stockPool.id }).from(stockPool).where(eq(stockPool.stockCode, '999999'))).length);
    console.log(`  对照（非影子）run=${controlOutcome.runId} handler 调用=${writeHandlerCalls} stock_pool(999999)=${poolAfterControl}`);
    check(poolAfterControl === poolBefore + 1 && writeHandlerCalls === 1, '对照组真实执行 handler 并写入 1 行（证明守卫只拦影子）');

    // ───────────────────────── D4 resume（节点抛错） ─────────────────────────
    section('D4 resume（真实节点抛错）：变量恢复 + 已完成节点不重跑');
    const resumeWorkflow = await createWorkflow('resume', chainDefinition([
      { nodeKey: 'setvar', handlerKey: 'cd_setvar', outputs: ['token'] },
      { nodeKey: 'boom', handlerKey: 'cd_boom' },
    ]));
    created.push(resumeWorkflow);

    const failedOutcome = await runWorkflow({ workflowKey: resumeWorkflow.workflowKey, userId: 1, input: { seed: 'resume-fail' } });
    const failedRun: any = (await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, failedOutcome.runId)))[0];
    const varsBefore = await aiWorkflowRunService.getRunVars(failedOutcome.runId);
    console.log(`  首跑 run=${failedOutcome.runId} status=${failedOutcome.status} currentNode=${failedRun.currentNodeKey} vars=${JSON.stringify(varsBefore)}`);
    check(failedOutcome.status === 'FAILED', `首跑进入 FAILED（实际 ${failedOutcome.status}）`);
    check(varsBefore.some((item) => item.varName === 'token' && item.value === 'v-abc123'), '中断前变量 token=v-abc123 已持久化');

    RULE_HANDLERS.cd_boom = async () => ({ output: { boomDone: true } });
    const resumedOutcome = await resumeWorkflowRun(failedOutcome.runId);
    const resumedSteps = await fetchSteps(failedOutcome.runId);
    const varsAfter = await aiWorkflowRunService.getRunVars(failedOutcome.runId);
    const setvarCount = resumedSteps.filter((step) => step.nodeKey === 'setvar').length;
    const boomCount = resumedSteps.filter((step) => step.nodeKey === 'boom').length;
    console.log(`  resume 后 status=${resumedOutcome.status} steps=${resumedSteps.length} setvar trace=${setvarCount} boom trace=${boomCount} vars=${JSON.stringify(varsAfter)}`);
    check(resumedOutcome.status === 'SUCCESS', `resume 后成功（实际 ${resumedOutcome.status}）`);
    check(JSON.stringify(varsAfter.map((item) => [item.varName, item.value])) === JSON.stringify(varsBefore.map((item) => [item.varName, item.value])), 'resume 后变量值与中断前完全一致');
    check(setvarCount === 1, `已完成的 setvar 节点未重跑（trace 仍 1 条，实际 ${setvarCount}）`);
    // 全局 node_max_retry=1：首跑 boom 失败会重试 2 次（2 条 trace），resume 成功 1 次 → 合计 3 条
    check(boomCount === 3, `失败节点按 maxRetry=1 重试后由 resume 成功（trace 2+1=3，实际 ${boomCount}）`);

    // ───────────────────────── D4 resume（真实进程 kill） ─────────────────────────
    section('D4 resume（真实进程 kill）：RUNNING 遗留 → INTERRUPTED → resume');
    const killWorkflow = await createWorkflow('kill', chainDefinition([
      { nodeKey: 'setvar', handlerKey: 'cd_setvar', outputs: ['token'] },
      { nodeKey: 'slow', handlerKey: 'cd_slow' },
    ]));
    created.push(killWorkflow);

    const childScript = path.resolve(process.cwd(), 'scripts/cd-kill-child.ts');
    const child = spawn(process.execPath, [path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'), childScript], {
      cwd: process.cwd(),
      env: { ...process.env, CD_WF_KEY: killWorkflow.workflowKey },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childOutput = '';
    let childExit: { code: number | null; signal: string | null } | null = null;
    child.stdout?.on('data', (chunk) => { childOutput += String(chunk); });
    child.stderr?.on('data', (chunk) => { childOutput += String(chunk); });
    child.on('exit', (code, signal) => { childExit = { code, signal }; });

    let killedRunId: number | null = null;
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      const rows: any[] = await db.select().from(aiWorkflowRuns)
        .where(eq(aiWorkflowRuns.workflowId, killWorkflow.workflowId));
      const running = rows.find((row) => String(row.status) === 'RUNNING');
      // currentNodeKey 只在节点完成时刷新，slow 执行期间仍是 setvar；
      // 以「token 变量已落库」作为 setvar 已完成的证据，此时进程一定正卡在 slow。
      if (running) {
        const tokenRows = await db.select({ id: aiWorkflowRunVars.id }).from(aiWorkflowRunVars)
          .where(and(eq(aiWorkflowRunVars.runId, Number(running.id)), eq(aiWorkflowRunVars.varName, 'token')));
        if (tokenRows.length > 0) { killedRunId = Number(running.id); break; }
      }
      if (childExit) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (killedRunId === null) {
      console.log(`  子进程诊断：exit=${JSON.stringify(childExit)} output=${JSON.stringify(childOutput.trim().slice(0, 500))}`);
    }
    check(killedRunId !== null, `子进程已跑到 slow 节点并处于 RUNNING（runId=${killedRunId}）`);
    if (killedRunId === null) {
      check(false, '子进程未进入 RUNNING，跳过后续 kill→resume 证据');
      return;
    }
    child.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 800));

    const afterKill: any = (await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, killedRunId!)))[0];
    console.log(`  kill 后 run=${killedRunId} status=${afterKill.status} currentNode=${afterKill.currentNodeKey}；子进程输出=${JSON.stringify(childOutput.trim().slice(0, 120))}`);
    check(String(afterKill.status) === 'RUNNING', '进程 kill 后 DB 留下真实 RUNNING 遗留（无收尾事务）');

    const interrupted = await aiWorkflowRunService.interruptStaleRuns();
    const afterInterrupt: any = (await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, killedRunId!)))[0];
    const varsAfterKill = await aiWorkflowRunService.getRunVars(killedRunId!);
    console.log(`  interruptStaleRuns 影响 ${interrupted} 条；run 状态=${afterInterrupt.status}；vars=${JSON.stringify(varsAfterKill)}`);
    check(String(afterInterrupt.status) === 'INTERRUPTED', 'interruptStaleRuns 将 RUNNING 置为 INTERRUPTED');
    check(varsAfterKill.some((item) => item.varName === 'token' && item.value === 'v-abc123'), 'kill 前写入的变量 token 仍可恢复');

    RULE_HANDLERS.cd_slow = async () => ({ output: { slowDone: true } });
    const killResumed = await resumeWorkflowRun(killedRunId!);
    const killSteps = await fetchSteps(killedRunId!);
    const killVarsAfter = await aiWorkflowRunService.getRunVars(killedRunId!);
    const killSetvarCount = killSteps.filter((step) => step.nodeKey === 'setvar').length;
    console.log(`  resume 后 status=${killResumed.status} setvar trace=${killSetvarCount} vars=${JSON.stringify(killVarsAfter)}`);
    check(killResumed.status === 'SUCCESS', `kill 后 resume 成功（实际 ${killResumed.status}）`);
    check(JSON.stringify(killVarsAfter.map((item) => [item.varName, item.value])) === JSON.stringify(varsAfterKill.map((item) => [item.varName, item.value])), 'kill→resume 变量值一致');
    check(killSetvarCount === 1, `kill 前已完成的 setvar 节点未重跑（trace 仍 1 条，实际 ${killSetvarCount}）`);

    // ───────────────────────── D1 PARTIAL ─────────────────────────
    section('D1 PARTIAL：10 项里 1 项 skip');
    const partialMiddle = Array.from({ length: 10 }, (_, index) => {
      const nodeKey = `n${index + 1}`;
      return index === 4
        ? { nodeKey, handlerKey: 'cd_fail', onError: 'skip' as const }
        : { nodeKey, handlerKey: 'noop' };
    });
    RULE_HANDLERS.cd_fail = async () => { throw new Error('CD forced failure with onError=skip'); };
    const partialWorkflow = await createWorkflow('partial', chainDefinition(partialMiddle as any));
    created.push(partialWorkflow);

    const partialOutcome = await runWorkflow({ workflowKey: partialWorkflow.workflowKey, userId: 1, input: {}, bizKey: 'biz_partial' });
    const partialSteps = await fetchSteps(partialOutcome.runId);
    const partialRun: any = (await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, partialOutcome.runId)))[0];
    const nodeSteps = partialSteps.filter((step) => /^n\d+$/.test(String(step.nodeKey)));
    const successNodes = nodeSteps.filter((step) => String(step.status) === 'SUCCESS');
    const failedNodes = nodeSteps.filter((step) => String(step.status) === 'FAILED');
    console.log(`  run=${partialOutcome.runId} status=${partialOutcome.status} 业务节点 trace=${nodeSteps.length} success=${successNodes.length} failed=${failedNodes.length}（${failedNodes.map((step) => step.nodeKey).join(',')}）`);
    console.log(`  errorCode=${partialRun.errorCode} errorMessage=${partialRun.errorMessage} fallbackUsed=${partialRun.fallbackUsed}`);
    check(partialOutcome.status === 'PARTIAL', `run 状态为 PARTIAL（实际 ${partialOutcome.status}）`);
    // 全局 node_max_retry=1：n5 会留下 2 条失败 trace，按「节点」去重后仍是 10 项中 9 成功 / 1 失败
    const distinctNodeKeys = new Set(nodeSteps.map((step) => String(step.nodeKey)));
    const successKeys = new Set(successNodes.map((step) => String(step.nodeKey)));
    check(distinctNodeKeys.size === 10 && successKeys.size === 9
      && failedNodes.every((step) => String(step.nodeKey) === 'n5'), '10 项中 9 项成功、1 项 skip（按节点去重）');
    check(failedNodes[0]?.nodeKey === 'n5', 'skip 项定位到 n5');
    check(partialSteps.some((step) => step.nodeKey === 'end' && String(step.status) === 'SUCCESS'), 'skip 后主流程仍走到 end');
    check(partialRun.fallbackUsed === false, 'PARTIAL 不触发旧路径回落（fallbackUsed=false）');

    const lean = await aiWorkflowRunService.listRunsLean({ workflowId: partialWorkflow.workflowId, page: 1, pageSize: 10 } as any);
    const leanRows = (lean as any).items ?? (lean as any).list ?? [];
    console.log(`  listRunsLean 读到 PARTIAL：${leanRows.map((row: any) => `${row.id}:${row.status}`).join(',')}`);
    check(leanRows.some((row: any) => String(row.status) === 'PARTIAL'), '状态映射未分叉：列表接口原样返回 PARTIAL');
  } finally {
    section('清理测试数据');
    await cleanup(created);
    await db.delete(stockPool).where(eq(stockPool.stockCode, '999999'));
    const after = await tableCounts();
    const poolAfter = Number((await db.select({ id: stockPool.id }).from(stockPool).where(eq(stockPool.stockCode, '999999'))).length);
    console.log(`清理后计数：${JSON.stringify(after)}；stock_pool(999999)=${poolAfter}`);
    check(JSON.stringify(after) === JSON.stringify(before), '七表计数回到清理前基线');
    check(poolAfter === poolBefore, '业务表测试行已清回基线');
  }

  section('结果');
  console.log(`PASS ${passed} / FAIL ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('C-D 真跑验证异常中止:', error);
  process.exit(1);
});
