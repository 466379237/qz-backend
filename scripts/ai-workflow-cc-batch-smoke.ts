import 'dotenv/config';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { asc, eq, inArray } from 'drizzle-orm';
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
} from '../src/db/schema.js';
import { runWorkflow, resumeWorkflowRun } from '../src/modules/ai-workflow/engine.js';
import { getRunController } from '../src/modules/ai-workflow/runRegistry.js';
import { RULE_HANDLERS } from '../src/modules/ai-workflow/handlers/rule.handlers.js';
import { aiModeService } from '../src/modules/data-analysis/providers/aiMode.provider.js';
import { aiWorkflowRunService } from '../src/services/aiWorkflowRun.service.js';
import { normalizeDefinition } from '../src/modules/ai-workflow/definition.js';
import { hashDefinition } from '../src/modules/ai-workflow/hash.js';
import type { WorkflowDefinition } from '../src/modules/ai-workflow/types.js';

/**
 * C-C 真跑验证：批量容器 / 扇出聚合 / 迭代 trace / 按项续跑 / 配额 / 顺序
 *
 * 所有工作流都用 cc_* 测试专用 key，跑完按 workflowId 级联清理并给出前后计数。
 * 断言点对应用户要求：
 *   1) 100 项、并发 4 跑完；中途 cancel ≤5s
 *   2) 10 次运行 array 聚合顺序一致（按输入序）
 *   3) 单只失败不拖累整批（{_error} 下标对得上）
 *   4) kill 后 resume 只重跑未完成项（已完成项 trace 不增）
 *   5) 配额超限真实调用数为 0（llmAttempts 证据）
 *   6) stock_eval_v1 定义 hash 不变
 */

const STOCK_EVAL_EXPECTED_HASH = '1312069318b8978b070ee9e6e62648952b1a5e2853dd13aaf9163b9b123907f5';

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
  }
}

function section(title: string) {
  console.log(`\n===== ${title} =====`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface CreatedWorkflow { workflowId: number; versionId: number; workflowKey: string }

async function createWorkflow(name: string, definition: WorkflowDefinition): Promise<CreatedWorkflow> {
  const db = getDb();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const workflowKey = `cc_${name}_${suffix}`.slice(0, 64);
  const definitionHash = createHash('sha256').update(JSON.stringify(definition)).digest('hex');

  const [workflowInsert]: any = await db.insert(aiWorkflows).values({
    uuid: generateUuid(),
    workflowKey,
    workflowName: `C-C ${name}（测试专用）`,
    description: 'C-C 真跑验证，跑完删除',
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
    remark: 'C-C smoke',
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

  await db.update(aiWorkflows).set({ currentVersionId: versionId, status: 'PUBLISHED' } as any)
    .where(eq(aiWorkflows.id, workflowId));
  return { workflowId, versionId, workflowKey };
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

async function fetchSteps(runId: number) {
  const db = getDb();
  return db.select().from(aiWorkflowStepRuns)
    .where(eq(aiWorkflowStepRuns.runId, runId))
    .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
}

/** 标准容器定义：start → batch → [read → exit] → after → end */
function batchDefinition(options: {
  sourceVar?: string;
  concurrency?: number;
  onItemError?: string;
  aggregate?: any;
  maxItems?: number;
  limits?: Record<string, any>;
  readConfig?: Record<string, any>;
  /** 入口节点失败策略：'fail' 才会把失败冒泡到「项级」，用于验证 onItemError */
  readOnError?: string;
  exitConfig?: Record<string, any>;
  exitNodeType?: 'rule' | 'llm';
} = {}): WorkflowDefinition {
  const nodes: any[] = [
    { nodeKey: 'start', nodeType: 'start', seq: 1 },
    {
      nodeKey: 'batch', nodeType: 'batch', seq: 2, outputs: ['results'],
      config: {
        sourceVar: options.sourceVar ?? 'input.stocks',
        concurrency: options.concurrency ?? 4,
        onItemError: options.onItemError ?? 'continue',
        aggregate: options.aggregate ?? { type: 'array' },
        maxItems: options.maxItems ?? 200,
      },
    },
    { nodeKey: 'itemRead', nodeType: 'rule', handlerKey: 'cc_read', parentBatchKey: 'batch', seq: 3, onError: options.readOnError, config: options.readConfig ?? {} },
    {
      nodeKey: 'itemExit', nodeType: options.exitNodeType ?? 'rule', handlerKey: options.exitNodeType === 'llm' ? undefined : 'cc_exit',
      parentBatchKey: 'batch', seq: 4, config: options.exitConfig ?? (options.exitNodeType === 'llm' ? { modeId: 1, modelId: 1 } : {}),
    },
    { nodeKey: 'after', nodeType: 'rule', handlerKey: 'cc_after', seq: 5 },
    { nodeKey: 'end', nodeType: 'end', seq: 6 },
  ];
  const edges: any[] = [
    { from: 'start', to: 'batch' },
    { from: 'batch', to: 'itemRead' },
    { from: 'itemRead', to: 'itemExit' },
    { from: 'itemExit', to: 'after' },
    { from: 'after', to: 'end' },
  ];
  return { nodes, edges, schemaVersion: 2, ...(options.limits ? { limits: options.limits } : {}) } as any;
}

function stocks(count: number, prefix = 'S'): Array<{ key: string; n: number }> {
  return Array.from({ length: count }, (_, index) => ({ key: `${prefix}${index}`, n: index }));
}

async function main() {
  await initDatabase();
  const db = getDb();
  const before = await tableCounts();
  console.log(`清理前计数：${JSON.stringify(before)}`);

  const created: CreatedWorkflow[] = [];
  let providerCalls = 0;
  const realProviderRun = aiModeService.run.bind(aiModeService);

  // 并发观测：容器里同时在跑的节点数（证明「并发上限」真的生效，而不是串行/无限并发）
  let inFlight = 0;
  let maxInFlight = 0;
  const resetConcurrencyProbe = () => { inFlight = 0; maxInFlight = 0; };
  const track = async <T>(task: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await task();
    } finally {
      inFlight -= 1;
    }
  };

  const ccFailure = (message: string) => Object.assign(new Error(message), { code: 2001, errorCode: 'NODE_FAILED' });

  // 测试 handler：读/出口/伪造 LLM 计数
  RULE_HANDLERS.cc_read = async (node: any, ctx: any) => track(async () => {
    const config = node.config ?? {};
    if (config.sleepMs) await sleep(Number(config.sleepMs));
    const index = Number(ctx.iteration?.index);
    if (Array.isArray(config.failIndexes) && config.failIndexes.includes(index)) {
      throw ccFailure(`cc_read forced failure at index ${index}`);
    }
    return { output: { item: ctx.iteration?.item, index } };
  });
  RULE_HANDLERS.cc_exit = async (node: any, ctx: any) => track(async () => {
    const config = node.config ?? {};
    const index = Number(ctx.iteration?.index);
    // 让完成顺序与输入顺序相反：index 越大越快
    if (config.reverseDelay) await sleep((Number(config.total ?? 10) - index) * 2);
    if (config.sleepMs) await sleep(Number(config.sleepMs));
    if (Array.isArray(config.failIndexes) && config.failIndexes.includes(index)) {
      throw ccFailure(`cc_exit forced failure at index ${index}`);
    }
    return { output: { index, key: ctx.iteration?.item?.key ?? null, n: ctx.iteration?.item?.n ?? null } };
  });
  RULE_HANDLERS.cc_after = async () => ({ output: { afterDone: true } });

  try {
    // ───────────── 1) 100 项 / 并发 4 / cancel ≤5s ─────────────
    section('C-C2 100 项并发 4 跑完 + 中途 cancel ≤5s');
    const bigWorkflow = await createWorkflow('big100', batchDefinition({
      readConfig: { sleepMs: 3 }, exitConfig: { sleepMs: 3 }, limits: { maxSteps: 400, maxLlmCalls: 10 },
    }));
    created.push(bigWorkflow);
    resetConcurrencyProbe();
    const bigStart = Date.now();
    const bigOutcome = await runWorkflow({
      workflowKey: bigWorkflow.workflowKey, userId: 1, input: { stocks: stocks(100) },
    });
    const bigDuration = Date.now() - bigStart;
    const bigVars = await aiWorkflowRunService.getRunVars(bigOutcome.runId);
    const bigResults = bigVars.find((item) => item.varName === 'results')?.value as any[];
    const bigSteps = await fetchSteps(bigOutcome.runId);
    const bigIterationSteps = bigSteps.filter((step) => step.nodeKey === 'itemRead' || step.nodeKey === 'itemExit');
    console.log(`  100 项：status=${bigOutcome.status} 耗时=${bigDuration}ms totalSteps=${bigOutcome.totalSteps} 迭代 step=${bigIterationSteps.length} 数组长度=${bigResults?.length} 观测最大并发=${maxInFlight}`);
    check(bigOutcome.status === 'SUCCESS', `100 项执行成功（实际 ${bigOutcome.status}）`);
    check(Array.isArray(bigResults) && bigResults.length === 100, `聚合数组长度 100（实际 ${bigResults?.length}）`);
    check(bigIterationSteps.every((step) => step.iterationKey !== null && step.parentStepId !== null), '所有迭代 step 都有 iteration_key / parent_step_id');
    check(new Set(bigIterationSteps.map((step) => step.iterationKey)).size === 100, '100 个迭代 key 分组完整');
    check(bigOutcome.totalSteps >= 200 + 4, `步数按「项 × 步」累计（totalSteps=${bigOutcome.totalSteps} ≥ 204）`);
    check(maxInFlight >= 2 && maxInFlight <= 4, `并发上限 4 生效（观测最大并发 ${maxInFlight}）`);
    check(bigDuration < 60000, `100 项未触发超时（耗时 ${bigDuration}ms < 60000ms）`);

    // cancel：20 项 × 800ms，concurrency 4
    const cancelWorkflow = await createWorkflow('cancel', batchDefinition({
      readConfig: { sleepMs: 0 }, exitConfig: { sleepMs: 800 }, limits: { maxSteps: 200, maxLlmCalls: 10 },
    }));
    created.push(cancelWorkflow);
    let cancelRunId: number | null = null;
    const cancelPromise = runWorkflow({
      workflowKey: cancelWorkflow.workflowKey, userId: 1, input: { stocks: stocks(20, 'C') },
    });
    const findDeadline = Date.now() + 5000;
    while (Date.now() < findDeadline) {
      const rows: any[] = await db.select().from(aiWorkflowRuns)
        .where(eq(aiWorkflowRuns.workflowId, cancelWorkflow.workflowId));
      const running = rows.find((row) => String(row.status) === 'RUNNING');
      if (running) { cancelRunId = Number(running.id); break; }
      await sleep(100);
    }
    let cancelElapsed = -1;
    let cancelOutcome: any = null;
    if (cancelRunId !== null) {
      const controller = getRunController(cancelRunId);
      const abortAt = Date.now();
      controller?.abort();
      cancelOutcome = await cancelPromise;
      cancelElapsed = Date.now() - abortAt;
    }
    console.log(`  cancel：run=${cancelRunId} status=${cancelOutcome?.status} abort→收尾=${cancelElapsed}ms`);
    check(cancelRunId !== null && cancelElapsed >= 0 && cancelElapsed <= 5000,
      `cancel ≤5s 生效（实际 ${cancelElapsed}ms）`);
    check(cancelOutcome?.status === 'CANCELLED', `取消后 run 状态 CANCELLED（实际 ${cancelOutcome?.status}）`);

    // ───────────── 2) 10 次运行聚合顺序一致 ─────────────
    section('C-C3 array 聚合按输入序（10 次运行，完成顺序与输入相反）');
    const orderWorkflow = await createWorkflow('order10', batchDefinition({
      exitConfig: { reverseDelay: true, total: 10 }, limits: { maxSteps: 100, maxLlmCalls: 10 },
    }));
    created.push(orderWorkflow);
    const orderRuns: any[] = [];
    for (let runIndex = 0; runIndex < 10; runIndex += 1) {
      const outcome = await runWorkflow({
        workflowKey: orderWorkflow.workflowKey, userId: 1, input: { stocks: stocks(10, 'O') },
      });
      const vars = await aiWorkflowRunService.getRunVars(outcome.runId);
      const results = vars.find((item) => item.varName === 'results')?.value as any[];
      orderRuns.push({ runId: outcome.runId, status: outcome.status, order: results.map((item) => item.index) });
    }
    const expectedOrder = Array.from({ length: 10 }, (_, index) => index);
    const allOrdered = orderRuns.every((item) => JSON.stringify(item.order) === JSON.stringify(expectedOrder));
    console.log(`  10 次顺序：${orderRuns.map((item) => item.order.join('')).join(' / ')}`);
    check(allOrdered, '10 次运行数组顺序均等于输入序 0..9');

    // ───────────── 3) 单项失败不拖累整批 ─────────────
    section('C-C3 单项失败：{_error} 占位 / 长度不变 / 下标对得上');
    const failWorkflow = await createWorkflow('onefail', batchDefinition({
      // 节点级 onError=fail 才会把失败冒泡成「项失败」，再由容器 onItemError=continue 留 {_error}
      readConfig: { failIndexes: [4] }, readOnError: 'fail', limits: { maxSteps: 100, maxLlmCalls: 10 },
    }));
    created.push(failWorkflow);
    const failOutcome = await runWorkflow({
      workflowKey: failWorkflow.workflowKey, userId: 1, input: { stocks: stocks(10, 'F') },
    });
    const failVars = await aiWorkflowRunService.getRunVars(failOutcome.runId);
    const failResults = failVars.find((item) => item.varName === 'results')?.value as any[];
    const failSteps = await fetchSteps(failOutcome.runId);
    const errorItems = failResults.filter((item) => item._error);
    console.log(`  status=${failOutcome.status} 长度=${failResults.length} 失败项=${JSON.stringify(errorItems)}`);
    check(failOutcome.status === 'PARTIAL', `run 状态 PARTIAL（实际 ${failOutcome.status}）`);
    check(failResults.length === 10, `数组长度不变（实际 ${failResults.length}）`);
    check(errorItems.length === 1 && errorItems[0]._error.iterationNo === 4, '失败项下标 4 且保留 {_error}');
    check(failResults.every((item, index) => (index === 4 ? item._error?.iterationNo === 4 : item.index === index)), '成功项下标与输入一一对应');
    const failIterationSteps = failSteps.filter((step) => step.iterationKey?.startsWith('batch#4'));
    console.log(`  失败项 trace：${failIterationSteps.map((step) => `${step.nodeKey}:${step.status}@${step.iterationKey}`).join(', ')}`);
    check(failIterationSteps.some((step) => step.nodeKey === 'itemRead' && step.status === 'FAILED'), '失败项在 itemRead 留下 FAILED trace');

    // ───────────── 4) 按项续跑（真实进程 kill） ─────────────
    section('C-C5 kill → resume：只重跑未完成项，已完成项 trace 不增');
    const resumeWorkflow = await createWorkflow('killresume', batchDefinition({
      limits: { maxSteps: 100, maxLlmCalls: 10 },
    }));
    created.push(resumeWorkflow);
    const childScript = path.resolve(process.cwd(), 'scripts/cc-batch-kill-child.ts');
    const child = spawn(process.execPath, [path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'), childScript], {
      cwd: process.cwd(),
      env: { ...process.env, CC_WF_KEY: resumeWorkflow.workflowKey, CC_ITEMS: '10' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childOutput = '';
    let childExited = false;
    child.stdout?.on('data', (chunk) => { childOutput += String(chunk); });
    child.stderr?.on('data', (chunk) => { childOutput += String(chunk); });
    child.on('exit', () => { childExited = true; });

    let killedRunId: number | null = null;
    const resumeDeadline = Date.now() + 40000;
    while (Date.now() < resumeDeadline) {
      const rows: any[] = await db.select().from(aiWorkflowRuns)
        .where(eq(aiWorkflowRuns.workflowId, resumeWorkflow.workflowId));
      const running = rows.find((row) => String(row.status) === 'RUNNING');
      if (running) {
        const steps = await fetchSteps(Number(running.id));
        const done = steps.filter((step) => step.nodeKey === 'itemExit' && step.status === 'SUCCESS'
          && step.iterationNo !== null && Number(step.iterationNo) < 2);
        if (done.length >= 2) { killedRunId = Number(running.id); break; }
      }
      if (childExited) break;
      await sleep(100);
    }
    if (killedRunId === null) {
      console.log(`  子进程诊断：exited=${childExited} output=${JSON.stringify(childOutput.trim().slice(0, 500))}`);
      check(false, '子进程未进入可 kill 状态，跳过按项续跑证据');
    } else {
      const beforeKillSteps = await fetchSteps(killedRunId);
      const completedBefore = beforeKillSteps.filter((step) => step.nodeKey === 'itemExit' && step.status === 'SUCCESS'
        && Number(step.iterationNo) < 2);
      const readBefore = beforeKillSteps.filter((step) => step.nodeKey === 'itemRead'
        && Number(step.iterationNo) < 2);
      console.log(`  kill 前：run=${killedRunId} 已完成项=${completedBefore.map((step) => step.iterationNo).join(',')} 其 read trace=${readBefore.length}`);
      child.kill('SIGKILL');
      await sleep(800);

      await aiWorkflowRunService.interruptStaleRuns();
      // 家长进程把慢 handler 换成快 handler（子进程里是 30s 慢）
      const resumedOutcome = await resumeWorkflowRun(killedRunId);
      const afterSteps = await fetchSteps(killedRunId);
      const completedAfter = afterSteps.filter((step) => step.nodeKey === 'itemExit' && step.status === 'SUCCESS'
        && Number(step.iterationNo) < 2);
      const readAfter = afterSteps.filter((step) => step.nodeKey === 'itemRead'
        && Number(step.iterationNo) < 2);
      const resumedVars = await aiWorkflowRunService.getRunVars(killedRunId);
      const resumedResults = resumedVars.find((item) => item.varName === 'results')?.value as any[];
      console.log(`  resume：status=${resumedOutcome.status} 已完成项 trace read=${readAfter.length} exit=${completedAfter.length} 数组长度=${resumedResults?.length}`);
      check(resumedOutcome.status === 'SUCCESS', `resume 后成功（实际 ${resumedOutcome.status}）`);
      check(readAfter.length === readBefore.length && completedAfter.length === completedBefore.length,
        `已完成项 trace 不增加（read ${readBefore.length}→${readAfter.length}，exit ${completedBefore.length}→${completedAfter.length}）`);
      check(Array.isArray(resumedResults) && resumedResults.length === 10, `续跑后数组长度 10（实际 ${resumedResults?.length}）`);
      check(resumedResults.every((item, index) => item.index === index), '续跑后各下标结果完整且对得上');
      check(resumedVars.filter((item) => item.varName === 'results').length === 1, 'results 变量只有 1 行（不重复写库）');
      const parentIds = new Set(afterSteps.filter((step) => step.iterationKey !== null).map((step) => step.parentStepId));
      check(parentIds.size === 1, `全部迭代 step 挂在同一个容器父步骤（实际 ${parentIds.size} 个）`);
    }

    // ───────────── 5) 配额超限真实调用为 0 ─────────────
    section('C-C4 配额：超限前拦截，真实 provider 调用不增加');
    aiModeService.run = (async () => {
      providerCalls += 1;
      return {
        run: { id: 1, status: 'success', temperature: 0, promptTokens: 1, completionTokens: 1, costYuan: 0 },
        responseLog: 'cc-fake-llm',
        parseStatus: 'none',
        parseResult: null,
        llmCallCount: 1,
      } as any;
    }) as any;

    const zeroWorkflow = await createWorkflow('quota0', batchDefinition({
      exitNodeType: 'llm', limits: { maxSteps: 100, maxLlmCalls: 0 },
    }));
    created.push(zeroWorkflow);
    const zeroStartCalls = providerCalls;
    const zeroOutcome = await runWorkflow({
      workflowKey: zeroWorkflow.workflowKey, userId: 1, input: { stocks: stocks(6, 'Z') },
    });
    const zeroProviderDelta = providerCalls - zeroStartCalls;
    const zeroSteps = await fetchSteps(zeroOutcome.runId);
    const zeroBlocked = zeroSteps.filter((step) => step.nodeKey === 'itemExit' && step.status === 'FAILED');
    console.log(`  maxLlmCalls=0：status=${zeroOutcome.status} llmAttempts=${zeroOutcome.llmAttempts} provider Δ=${zeroProviderDelta} 被拦 trace=${zeroBlocked.length}`);
    check(zeroOutcome.llmAttempts === 0, `llmAttempts=0（实际 ${zeroOutcome.llmAttempts}）`);
    check(zeroProviderDelta === 0, `真实 provider 调用 0 次（实际 ${zeroProviderDelta}）`);
    check(zeroBlocked.some((step) => String(step.errorMessage ?? '').includes('MAX_LLM_CALLS')), 'trace 记录 MAX_LLM_CALLS 拦截');

    const quotaWorkflow = await createWorkflow('quota2', batchDefinition({
      exitNodeType: 'llm', limits: { maxSteps: 100, maxLlmCalls: 2 },
    }));
    created.push(quotaWorkflow);
    const quotaStartCalls = providerCalls;
    const quotaOutcome = await runWorkflow({
      workflowKey: quotaWorkflow.workflowKey, userId: 1, input: { stocks: stocks(6, 'Q') },
    });
    const quotaProviderDelta = providerCalls - quotaStartCalls;
    console.log(`  maxLlmCalls=2：status=${quotaOutcome.status} llmAttempts=${quotaOutcome.llmAttempts} provider Δ=${quotaProviderDelta}`);
    check(quotaOutcome.llmAttempts === 2, `attempts 恰为上限 2（实际 ${quotaOutcome.llmAttempts}）`);
    check(quotaProviderDelta === 2, `超限后真实调用不增加（provider Δ=${quotaProviderDelta}）`);

    aiModeService.run = realProviderRun as any;

    // ───────────── 6) stock_eval_v1 零影响 ─────────────
    section('stock_eval_v1 零影响：定义 hash 与容器/limits 结构复核');
    const [stockEvalWorkflow]: any = await db.select().from(aiWorkflows)
      .where(eq(aiWorkflows.workflowKey, 'stock_eval_v1'));
    const [stockEvalVersion]: any = await db.select().from(aiWorkflowVersions)
      .where(eq(aiWorkflowVersions.id, Number(stockEvalWorkflow?.currentVersionId)));
    const normalized = normalizeDefinition(stockEvalVersion?.definition);
    const actualHash = hashDefinition(normalized);
    console.log(`  workflow=${stockEvalWorkflow?.workflowKey} currentVersion=${stockEvalWorkflow?.currentVersionId} hash=${actualHash}`);
    check(actualHash === STOCK_EVAL_EXPECTED_HASH, `stock_eval_v1 定义 hash 未变（${actualHash}）`);
    check(normalized.nodes.every((node) => node.nodeType !== 'batch'), 'stock_eval_v1 不含 batch 容器节点');
    const normalizedLimits = (normalized.limits ?? {}) as Record<string, any>;
    check(Object.values(normalizedLimits).every((value) => value === null),
      `stock_eval_v1 未配置 limits（行为与今天一致，实际 ${JSON.stringify(normalizedLimits)}）`);

    // ───────────── 7) trace 证据汇总 ─────────────
    section('C-C5 trace 证据：迭代分组 / 失败项下标');
    const evidenceSteps = await fetchSteps(failOutcome.runId);
    const groups = new Map<string, number>();
    for (const step of evidenceSteps) {
      if (!step.iterationKey) continue;
      groups.set(String(step.iterationKey), (groups.get(String(step.iterationKey)) ?? 0) + 1);
    }
    console.log(`  迭代分组：${Array.from(groups.entries()).map(([key, count]) => `${key}×${count}`).join(' ')}`);
    const batchStep = evidenceSteps.find((step) => step.nodeKey === 'batch');
    console.log(`  容器父步骤：id=${batchStep?.id} seq=${batchStep?.seq} status=${batchStep?.status} iterationNo=${batchStep?.iterationNo}`);
    check(groups.size === 10, `10 个迭代分组（实际 ${groups.size}）`);
    check(batchStep?.iterationNo === null && batchStep?.parentStepId === null, '容器父步骤不带 iteration_no / parent_step_id');
  } finally {
    aiModeService.run = realProviderRun as any;
    section('清理测试数据');
    await cleanup(created);
    const after = await tableCounts();
    console.log(`清理后计数：${JSON.stringify(after)}`);
    check(JSON.stringify(after) === JSON.stringify(before), '七表计数回到清理前基线');
  }

  section('结果');
  console.log(`PASS ${passed} / FAIL ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
