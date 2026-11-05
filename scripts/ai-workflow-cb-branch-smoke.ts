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
  aiWorkflowRunVars,
  aiWorkflowIdempotency,
} from '../src/db/schema.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import type { WorkflowDefinition } from '../src/modules/ai-workflow/types.js';

/**
 * C-B 真跑补验：三分支 + default 兜底连续 20 次
 *
 * 只用测试专用 workflow_key（c_branch_smoke_*），绝不动 stock_eval_v1、不发布正式版本。
 * 每次 run 的判定依据全部取自落库 trace：
 *   - branch 节点 trace 的 edge_key = 实际命中的边；
 *   - branch 节点 output_json.branch.evaluated / notEvaluated / defaulted = 求值过程；
 *   - 下游路径节点在 trace 里「有且仅有命中那条」= 只执行命中边。
 * 跑完按 workflowId 级联清理，并打印清理前后计数。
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

interface CreatedWorkflow { workflowId: number; versionId: number; workflowKey: string }

async function createWorkflow(definition: WorkflowDefinition): Promise<CreatedWorkflow> {
  const db = getDb();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const workflowKey = `c_branch_smoke_${suffix}`.slice(0, 64);
  const definitionHash = createHash('sha256').update(JSON.stringify(definition)).digest('hex');

  const [workflowInsert]: any = await db.insert(aiWorkflows).values({
    uuid: generateUuid(),
    workflowKey,
    workflowName: 'C-B 分支冒烟（测试专用）',
    description: '20 次分支命中验证，跑完删除',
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
    remark: 'C-B smoke',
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

  return { workflowId, versionId, workflowKey };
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

async function cleanupWorkflow(item: CreatedWorkflow): Promise<void> {
  const db = getDb();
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

/** 三分支 + default 定义：条件全部读 input.mode，变量型 handler，不开表达式后门 */
function buildDefinition(): WorkflowDefinition {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', seq: 1 },
      { nodeKey: 'branch', nodeType: 'branch', seq: 2 },
      { nodeKey: 'pathA', nodeType: 'rule', handlerKey: 'noop', seq: 3 },
      { nodeKey: 'pathB', nodeType: 'rule', handlerKey: 'noop', seq: 4 },
      { nodeKey: 'pathC', nodeType: 'rule', handlerKey: 'noop', seq: 5 },
      { nodeKey: 'pathD', nodeType: 'rule', handlerKey: 'noop', seq: 6 },
      { nodeKey: 'end', nodeType: 'end', seq: 7 },
    ],
    edges: [
      { from: 'start', to: 'branch' },
      {
        from: 'branch', to: 'pathA', edgeKey: 'edge_A', priority: 1,
        conditionKey: 'var.equals', conditionArgs: { source: 'input.mode', value: 'A' },
      },
      {
        from: 'branch', to: 'pathB', edgeKey: 'edge_B', priority: 2,
        conditionKey: 'var.equals', conditionArgs: { source: 'input.mode', value: 'B' },
      },
      {
        from: 'branch', to: 'pathC', edgeKey: 'edge_C', priority: 3,
        conditionKey: 'var.equals', conditionArgs: { source: 'input.mode', value: 'C' },
      },
      { from: 'branch', to: 'pathD', edgeKey: 'edge_default', priority: 4, isDefault: true },
      { from: 'pathA', to: 'end' },
      { from: 'pathB', to: 'end' },
      { from: 'pathC', to: 'end' },
      { from: 'pathD', to: 'end' },
    ],
    schemaVersion: 2,
  };
}

/** 每组期望：命中边 / 未求值的条件边 / 是否 default */
const EXPECT: Record<string, { edgeKey: string; notEvaluated: string[]; defaulted: boolean; pathNode: string }> = {
  A: { edgeKey: 'edge_A', notEvaluated: ['edge_B', 'edge_C'], defaulted: false, pathNode: 'pathA' },
  B: { edgeKey: 'edge_B', notEvaluated: ['edge_C'], defaulted: false, pathNode: 'pathB' },
  C: { edgeKey: 'edge_C', notEvaluated: [], defaulted: false, pathNode: 'pathC' },
  D: { edgeKey: 'edge_default', notEvaluated: [], defaulted: true, pathNode: 'pathD' },
};

async function main() {
  await initDatabase();
  const db = getDb();
  const before = await tableCounts();
  console.log(`清理前计数：${JSON.stringify(before)}`);

  let created: CreatedWorkflow | null = null;
  const allPathNodes = ['pathA', 'pathB', 'pathC', 'pathD'];

  try {
    created = await createWorkflow(buildDefinition());
    console.log(`测试工作流创建：${created.workflowKey}（workflowId=${created.workflowId}, versionId=${created.versionId}）`);

    section('1. 20 次执行：A×5 / B×5 / C×5 / D(default)×5');
    const modes = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'B', 'C', 'D'];
    const perGroup: Record<string, { runs: number; onlyMatched: number; edgeOk: number; notEvaluatedOk: number; defaultOk: number }> = {
      A: { runs: 0, onlyMatched: 0, edgeOk: 0, notEvaluatedOk: 0, defaultOk: 0 },
      B: { runs: 0, onlyMatched: 0, edgeOk: 0, notEvaluatedOk: 0, defaultOk: 0 },
      C: { runs: 0, onlyMatched: 0, edgeOk: 0, notEvaluatedOk: 0, defaultOk: 0 },
      D: { runs: 0, onlyMatched: 0, edgeOk: 0, notEvaluatedOk: 0, defaultOk: 0 },
    };
    const rows: any[] = [];

    for (let index = 0; index < modes.length; index++) {
      const mode = modes[index];
      const expected = EXPECT[mode];
      const outcome = await runWorkflow({
        workflowKey: created.workflowKey,
        userId: 1,
        input: { mode },
      });
      const steps = await fetchSteps(outcome.runId);
      const branchStep: any = steps.find((step) => step.nodeKey === 'branch');
      const branchInfo = branchStep?.outputJson ? JSON.parse(branchStep.outputJson).branch : null;
      const pathStepKeys = steps
        .map((step) => String(step.nodeKey))
        .filter((key) => allPathNodes.includes(key));
      const stat = perGroup[mode];
      stat.runs += 1;

      const onlyMatched = pathStepKeys.length === 1 && pathStepKeys[0] === expected.pathNode;
      const edgeOk = String(branchStep?.edgeKey ?? '') === expected.edgeKey
        && String(branchInfo?.matchedEdgeKey ?? '') === expected.edgeKey;
      const notEvaluatedOk = JSON.stringify(branchInfo?.notEvaluated ?? []) === JSON.stringify(expected.notEvaluated);
      const defaultOk = Boolean(branchInfo?.defaulted) === expected.defaulted;

      if (onlyMatched) stat.onlyMatched += 1;
      if (edgeOk) stat.edgeOk += 1;
      if (notEvaluatedOk) stat.notEvaluatedOk += 1;
      if (defaultOk) stat.defaultOk += 1;

      rows.push({
        no: index + 1,
        mode,
        runId: outcome.runId,
        status: outcome.status,
        totalSteps: outcome.totalSteps,
        matchedEdgeKey: branchInfo?.matchedEdgeKey,
        edgeKeyColumn: branchStep?.edgeKey,
        evaluated: (branchInfo?.evaluated ?? []).map((item: any) => `${item.edgeKey}:${item.matched}`),
        notEvaluated: branchInfo?.notEvaluated,
        defaulted: branchInfo?.defaulted,
        pathTraceKeys: pathStepKeys,
      });

      check(outcome.status === 'SUCCESS', `#${index + 1} 模式 ${mode}：run=SUCCESS（实际 ${outcome.status}）`);
      check(onlyMatched, `#${index + 1} 模式 ${mode}：下游只执行命中边（trace=${pathStepKeys.join(',') || '(空)'}，期望 ${expected.pathNode}）`);
      check(edgeOk, `#${index + 1} 模式 ${mode}：命中边=${expected.edgeKey}（trace.edge_key=${branchStep?.edgeKey}）`);
      check(notEvaluatedOk, `#${index + 1} 模式 ${mode}：notEvaluated=${JSON.stringify(expected.notEvaluated)}（实际 ${JSON.stringify(branchInfo?.notEvaluated)}）`);
      check(defaultOk, `#${index + 1} 模式 ${mode}：defaulted=${expected.defaulted}（实际 ${branchInfo?.defaulted}）`);
      check(steps.length === 4, `#${index + 1} 模式 ${mode}：trace 4 条（start+branch+path+end，实际 ${steps.length}）`);
    }

    section('2. 分组汇总');
    for (const key of ['A', 'B', 'C', 'D']) {
      const stat = perGroup[key];
      console.log(`  ${key}${key === 'D' ? '(default)' : ''}：${stat.runs} 次；只执行命中边 ${stat.onlyMatched}/${stat.runs}；命中边一致 ${stat.edgeOk}/${stat.runs}；notEvaluated 一致 ${stat.notEvaluatedOk}/${stat.runs}；defaulted 一致 ${stat.defaultOk}/${stat.runs}`);
    }
    console.log('\n  20 次明细（每次命中边 / 未求值边 / 下游 trace）：');
    for (const row of rows) {
      console.log(`   #${String(row.no).padStart(2)} mode=${row.mode} run=${row.runId} edge=${row.matchedEdgeKey} defaulted=${row.defaulted} evaluated=[${row.evaluated.join('|')}] notEvaluated=[${(row.notEvaluated ?? []).join(',')}] 下游 trace=[${row.pathTraceKeys.join(',')}]`);
    }
    const allOnlyMatched = ['A', 'B', 'C', 'D'].every((key) => perGroup[key].onlyMatched === perGroup[key].runs);
    check(allOnlyMatched, '20 次全部只执行命中边（无跨分支执行）');
    check(perGroup.D.runs === 5 && perGroup.D.defaultOk === 5, 'default 兜底组 5/5 走默认边且标记 defaulted=true');
  } finally {
    section('3. 清理测试数据');
    if (created) await cleanupWorkflow(created);
    const after = await tableCounts();
    console.log(`清理后计数：${JSON.stringify(after)}`);
    check(JSON.stringify(after) === JSON.stringify(before), '计数回到清理前基线');
    check(after.workflows === 1, `ai_workflows 仅剩正式工作流 1 条（实际 ${after.workflows}）`);
  }

  section('结果');
  console.log(`PASS ${passed} / FAIL ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('C-B 分支冒烟异常中止:', error);
  process.exit(1);
});
