/**
 * 验证：批量中途遇到供应商 402 时，已完成项结果不丢、只补失败占位。
 * 仅本地验证用，不提交。
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { generateUuid } from '../src/utils/uuid.js';
import {
  aiWorkflows,
  aiWorkflowVersions,
  aiWorkflowNodes,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
} from '../src/db/schema.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { aiModeService } from '../src/modules/data-analysis/providers/aiMode.provider.js';

function check(ok: boolean, label: string, extra?: unknown) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
  if (!ok) process.exitCode = 1;
}

async function main() {
  await initDatabase();
  const db = getDb();
  const definition: any = {
    schemaVersion: 2,
    nodes: [
      { nodeKey: 'start', nodeType: 'start', seq: 1 },
      {
        nodeKey: 'batch1',
        nodeType: 'batch',
        seq: 2,
        outputs: ['batchResults'],
        config: { sourceVar: 'input.items', itemVar: 'item', concurrency: 1, onItemError: 'continue', aggregate: { type: 'array' }, maxItems: 10 },
      },
      { nodeKey: 'bLlm', nodeType: 'llm', seq: 3, parentBatchKey: 'batch1', maxRetry: 0, config: { modeId: 1, modelId: 1 } },
      { nodeKey: 'end', nodeType: 'end', seq: 4 },
    ],
    edges: [
      { from: 'start', to: 'batch1' },
      { from: 'batch1', to: 'bLlm' },
      { from: 'bLlm', to: 'end' },
    ],
    limits: { maxLlmCalls: 10, maxSteps: 20, batchMaxItems: 10 },
  };
  const workflowKey = `__dev__/batch_fatal_${Date.now()}`;
  const [wf]: any = await db.insert(aiWorkflows).values({
    uuid: generateUuid(),
    workflowKey,
    workflowName: 'DEV batch fatal',
    description: 'dev',
    bizScene: 'SMOKE',
    status: 'PUBLISHED',
    enabled: true,
    createdBy: 1,
  } as any).$returningId();
  const workflowId = Number(wf.id);
  const [ver]: any = await db.insert(aiWorkflowVersions).values({
    uuid: generateUuid(),
    workflowId,
    versionNo: 1,
    definition,
    definitionHash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    status: 'PUBLISHED',
    publishedAt: new Date(),
    publishedBy: 1,
    remark: 'dev',
  } as any).$returningId();
  const versionId = Number(ver.id);
  for (const node of definition.nodes) {
    const next = definition.edges.find((edge: any) => edge.from === node.nodeKey)?.to ?? null;
    await db.insert(aiWorkflowNodes).values({
      uuid: generateUuid(),
      versionId,
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      nodeName: node.nodeKey,
      handlerKey: null,
      seq: node.seq,
      config: node.config ?? null,
      timeoutMs: null,
      maxRetry: node.maxRetry ?? null,
      nextNodeKey: next,
    } as any);
  }
  await db.update(aiWorkflows).set({ currentVersionId: versionId } as any).where(eq(aiWorkflows.id, workflowId));

  const originalRun = (aiModeService as any).run;
  let calls = 0;
  (aiModeService as any).run = async () => {
    calls += 1;
    if (calls <= 2) {
      return {
        run: { id: 800000 + calls, status: 'success', promptTokens: 1, completionTokens: 1, costYuan: '0' },
        parseStatus: 'success',
        parseResult: { ok: true },
        responseLog: '{"ok":true}',
        errorMessage: null,
        llmCallCount: 1,
      };
    }
    return {
      run: { id: 800000 + calls, status: 'error' },
      parseStatus: 'failed',
      responseLog: '',
      errorMessage: 'HTTP 402：Insufficient Balance (request_id: dev)',
      llmCallCount: 1,
    };
  };

  try {
    const outcome = await runWorkflow({
      workflowKey,
      userId: 1,
      input: { items: [1, 2, 3, 4] },
    });
    console.log('OUTCOME', JSON.stringify({
      status: outcome.status,
      errorCodeName: outcome.errorCodeName,
      batchOutputLen: Array.isArray(outcome.batchOutput) ? outcome.batchOutput.length : null,
      kinds: Array.isArray(outcome.batchOutput)
        ? outcome.batchOutput.map((item: any) => (item?._error ? `error:${item._error.errorCode}` : `ok:${item?.aiModeRunId}`))
        : null,
    }));
    check(outcome.status === 'FAILED', 'run=FAILED', outcome.status);
    check(outcome.errorCodeName === 'LLM_PROVIDER_ERROR', '细分错误码=LLM_PROVIDER_ERROR', outcome.errorCodeName);
    check(Array.isArray(outcome.batchOutput) && outcome.batchOutput.length === 4, 'batchOutput 长度=4', outcome.batchOutput?.length);
    check(Boolean(outcome.batchOutput?.[0]?.aiModeRunId), '第 1 项成功结果保留');
    check(Boolean(outcome.batchOutput?.[1]?.aiModeRunId), '第 2 项成功结果保留');
    check(outcome.batchOutput?.[2]?._error?.errorCode === 'LLM_PROVIDER_ERROR', '第 3 项（触发失败）保留真实错误码');
    check(outcome.batchOutput?.[3]?._error?.errorCode === 'LLM_PROVIDER_ERROR', '第 4 项（未启动）补失败占位');
  } finally {
    (aiModeService as any).run = originalRun;
    const runs = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, workflowId));
    const runIds = runs.map((row) => Number(row.id));
    if (runIds.length) {
      await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, runIds));
      await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, runIds));
    }
    await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, versionId));
    await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.id, versionId));
    await db.delete(aiWorkflows).where(eq(aiWorkflows.id, workflowId));
  }
  process.exit(process.exitCode ?? 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
