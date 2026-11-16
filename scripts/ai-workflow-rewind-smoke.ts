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
} from '../src/db/schema.js';
import { initToolHandlerRegistry } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { assertDefinitionForSave } from '../src/modules/ai-workflow/definition.js';
import { aiModeService } from '../src/modules/data-analysis/providers/aiMode.provider.js';
import type { WorkflowDefinition } from '../src/modules/ai-workflow/types.js';

/**
 * 失败回退冒烟测试（节点 rewindTo / maxRewindAttempts）
 *
 * 覆盖：
 *   1) 契约失败 → 回到上游 rule 节点重跑，回退次数用尽后 run FAILED；
 *   2) 契约失败 → 回到上游 llm 节点重跑，第二次输出合法则 run SUCCESS，并在 trace 留下纠偏信息；
 *   3) 定义期拒绝非法回退配置（目标不存在 / 指向自身 / 回退段含写副作用）。
 *
 * 测试数据统一用 __smoke__/rw_ 前缀，结束后级联清理。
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

interface CreatedWorkflow {
  workflowId: number;
  versionId: number;
  workflowKey: string;
}

async function createWorkflow(tag: string, definition: WorkflowDefinition): Promise<CreatedWorkflow> {
  const db = getDb();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}${passed}`;
  const workflowKey = `__smoke__/rw_${tag}_${suffix}`.slice(0, 64);
  const definitionHash = createHash('sha256').update(JSON.stringify(definition)).digest('hex');

  const [workflowInsert]: any = await db.insert(aiWorkflows).values({
    uuid: generateUuid(),
    workflowKey,
    workflowName: `SMOKE REWIND ${tag}`,
    description: 'rewind smoke',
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
    remark: 'rewind smoke',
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

function definitionText(definition: WorkflowDefinition): string {
  return JSON.stringify(definition);
}

async function main() {
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  check(gate.ok, `工具注册门禁通过（登记 ${gate.total} 条，异常 ${gate.offending.length} 条）`, gate.offending);

  const created: CreatedWorkflow[] = [];
  const realProviderRun = aiModeService.run.bind(aiModeService);

  try {
    // ---------- 1. 回退次数用尽 ----------
    section('1. 契约失败回退（rule 目标，次数用尽后 FAILED）');
    const exhaustedWf = await createWorkflow('exhausted', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'echo', nodeType: 'rule', handlerKey: 'echo', seq: 2 },
        {
          nodeKey: 'contract',
          nodeType: 'rule',
          handlerKey: 'outputContractValidate',
          seq: 3,
          config: { requiredKeys: ['code', 'name'] },
          rewindTo: 'echo',
          maxRewindAttempts: 1,
        },
        { nodeKey: 'end', nodeType: 'end', seq: 4 },
      ],
      edges: [
        { from: 'start', to: 'echo' },
        { from: 'echo', to: 'contract' },
        { from: 'contract', to: 'end' },
      ],
    });
    created.push(exhaustedWf);

    const exhaustedRun = await runWorkflow({
      workflowKey: exhaustedWf.workflowKey,
      userId: 1,
      input: {},
    });
    check(exhaustedRun.status === 'FAILED', `回退用尽 run=FAILED（实际 ${exhaustedRun.status}）`);
    check(exhaustedRun.errorCodeName === 'OUTPUT_CONTRACT_INVALID',
      `错误码 OUTPUT_CONTRACT_INVALID（实际 ${exhaustedRun.errorCodeName}）`);

    const exhaustedSteps = await fetchSteps(exhaustedRun.runId);
    const echoSteps = exhaustedSteps.filter((step) => step.nodeKey === 'echo' && step.status === 'SUCCESS');
    const contractFailures = exhaustedSteps.filter((step) => step.nodeKey === 'contract' && step.status === 'FAILED');
    check(echoSteps.length === 2, `echo 执行 2 次（首次 + 1 次回退，实际 ${echoSteps.length}）`);
    check(contractFailures.length === 2, `contract 失败 trace 2 条（实际 ${contractFailures.length}）`);
    check(new Set(exhaustedSteps.map((step) => Number(step.seq))).size === exhaustedSteps.length,
      '回退后 seq 仍唯一（不重复占用步序号）');

    // ---------- 2. 回退后成功 ----------
    section('2. 契约失败回退（llm 目标，第二次输出合法则 SUCCESS）');
    let llmCalls = 0;
    aiModeService.run = (async () => {
      llmCalls += 1;
      const parsed = llmCalls === 1
        ? { name: '贵州茅台' }
        : { code: '600519', name: '贵州茅台', assessment: '通过', suggest: '观望' };
      return {
        run: { id: 9001, status: 'success', temperature: 0, promptTokens: 1, completionTokens: 1, costYuan: 0 },
        responseLog: JSON.stringify({ parsed }),
        parseStatus: 'success',
        parseResult: { parsed },
        llmCallCount: 1,
      } as any;
    }) as any;

    const llmWf = await createWorkflow('llm', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        {
          nodeKey: 'llm',
          nodeType: 'llm',
          handlerKey: null,
          seq: 2,
          config: { modeId: 1, modelId: 1 },
        },
        {
          nodeKey: 'contract',
          nodeType: 'rule',
          handlerKey: 'outputContractValidate',
          seq: 3,
          config: { requiredKeys: ['code', 'name'] },
          rewindTo: 'llm',
          maxRewindAttempts: 1,
        },
        { nodeKey: 'end', nodeType: 'end', seq: 4 },
      ],
      edges: [
        { from: 'start', to: 'llm' },
        { from: 'llm', to: 'contract' },
        { from: 'contract', to: 'end' },
      ],
    });
    created.push(llmWf);

    const llmRun = await runWorkflow({
      workflowKey: llmWf.workflowKey,
      userId: 1,
      input: {},
    });
    check(llmRun.status === 'SUCCESS', `回退后第二次输出合法 run=SUCCESS（实际 ${llmRun.status}）`);
    check(llmCalls === 2, `LLM 实际调用 2 次（实际 ${llmCalls}）`);

    const llmSteps = await fetchSteps(llmRun.runId);
    const llmSuccessSteps = llmSteps.filter((step) => step.nodeKey === 'llm' && step.status === 'SUCCESS');
    check(llmSuccessSteps.length === 2, `llm 成功 trace 2 条（实际 ${llmSuccessSteps.length}）`);
    const secondInput = String(llmSuccessSteps[1]?.inputJson ?? '');
    check(secondInput.includes('rewind') && secondInput.includes('contract'),
      '第二次 llm trace 记录 rewind 来源', secondInput.slice(0, 300));
    check(secondInput.includes('字段缺失'), '纠偏信息包含字段级失败原因', secondInput.slice(0, 300));

    aiModeService.run = realProviderRun as any;

    // ---------- 3. 定义期拦截 ----------
    section('3. 定义期拦截非法回退配置');
    const baseDefinition = (rewindTo: string): WorkflowDefinition => ({
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'echo', nodeType: 'rule', handlerKey: 'echo', seq: 2 },
        {
          nodeKey: 'contract',
          nodeType: 'rule',
          handlerKey: 'outputContractValidate',
          seq: 3,
          rewindTo,
          maxRewindAttempts: 1,
        },
        { nodeKey: 'end', nodeType: 'end', seq: 4 },
      ],
      edges: [
        { from: 'start', to: 'echo' },
        { from: 'echo', to: 'contract' },
        { from: 'contract', to: 'end' },
      ],
    });

    for (const [label, rewindTo] of [
      ['目标不存在', 'missing'],
      ['目标指向自身', 'contract'],
    ] as const) {
      try {
        assertDefinitionForSave(baseDefinition(rewindTo));
        check(false, `${label} 应被拒绝`);
      } catch (error: any) {
        check(error?.errorCode === 'INVALID_DEFINITION', `${label} → INVALID_DEFINITION（实际 ${error?.errorCode}）`, error?.message);
      }
    }

    const writeEffectDefinition = baseDefinition('echo');
    (writeEffectDefinition.nodes[1] as any).writeEffect = true;
    try {
      assertDefinitionForSave(writeEffectDefinition);
      check(false, '回退段含写副作用节点应被拒绝');
    } catch (error: any) {
      check(error?.errorCode === 'INVALID_DEFINITION', `回退段含写副作用 → INVALID_DEFINITION（实际 ${error?.errorCode}）`, error?.message);
    }
  } finally {
    aiModeService.run = realProviderRun as any;
    for (const item of created) {
      try {
        await cleanupWorkflow(item);
      } catch (error: any) {
        console.warn(`  清理失败 ${item.workflowKey}: ${error?.message}`);
      }
    }
  }

  console.log(`\n结果：PASS ${passed} / FAIL ${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
