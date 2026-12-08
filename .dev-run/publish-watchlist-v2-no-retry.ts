/**
 * 发布 watchlist_purchase_v1 v2：仅把 watchLlm.maxRetry 设为 0。
 * 与编辑器发布语义一致：新版本 PUBLISHED、旧 PUBLISHED 归档、current_version_id 切换。
 * 一次性脚本，不提交。
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { generateUuid } from '../src/utils/uuid.js';
import { aiWorkflows, aiWorkflowVersions, aiWorkflowNodes } from '../src/db/schema.js';

const WORKFLOW_KEY = 'watchlist_purchase_v1';

async function main() {
  await initDatabase();
  const db = getDb();
  const [workflow] = await db.select().from(aiWorkflows)
    .where(and(eq(aiWorkflows.workflowKey, WORKFLOW_KEY)))
    .limit(1);
  if (!workflow) throw new Error(`workflow not found: ${WORKFLOW_KEY}`);

  const [current] = await db.select().from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, Number(workflow.currentVersionId)))
    .limit(1);
  if (!current) throw new Error('current version not found');

  const definition = typeof current.definition === 'string'
    ? JSON.parse(current.definition as any)
    : JSON.parse(JSON.stringify(current.definition));
  let patched = false;
  for (const node of definition.nodes ?? []) {
    if (node.nodeKey === 'watchLlm') {
      node.maxRetry = 0;
      patched = true;
    }
  }
  if (!patched) throw new Error('watchLlm node not found in definition');

  const [latest] = await db.select({ versionNo: aiWorkflowVersions.versionNo })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.workflowId, Number(workflow.id)))
    .orderBy(desc(aiWorkflowVersions.versionNo))
    .limit(1);
  const nextVersionNo = Number(latest?.versionNo ?? 0) + 1;

  await db.transaction(async (tx) => {
    // 归档所有旧 PUBLISHED，保证同时最多一个 PUBLISHED
    await tx.update(aiWorkflowVersions)
      .set({ status: 'ARCHIVED' })
      .where(and(
        eq(aiWorkflowVersions.workflowId, Number(workflow.id)),
        eq(aiWorkflowVersions.status, 'PUBLISHED'),
      ));

    const definitionText = JSON.stringify(definition);
    const [inserted]: any = await tx.insert(aiWorkflowVersions).values({
      uuid: generateUuid(),
      workflowId: Number(workflow.id),
      versionNo: nextVersionNo,
      definition: definition as any,
      definitionHash: createHash('sha256').update(definitionText).digest('hex'),
      status: 'PUBLISHED',
      publishedAt: new Date(),
      publishedBy: 1,
      remark: '关闭 watchLlm 节点重试（配额 48 对应 48 项）',
    } as any).$returningId();
    const versionId = Number(inserted.id);

    for (const node of definition.nodes ?? []) {
      const next = (definition.edges ?? []).find((edge: any) => edge.from === node.nodeKey)?.to ?? null;
      await tx.insert(aiWorkflowNodes).values({
        uuid: generateUuid(),
        versionId,
        nodeKey: node.nodeKey,
        nodeType: node.nodeType,
        nodeName: node.nodeName || node.nodeKey,
        handlerKey: node.handlerKey ?? null,
        seq: node.seq ?? 0,
        config: node.config ?? null,
        timeoutMs: node.timeoutMs ?? null,
        maxRetry: node.maxRetry ?? null,
        nextNodeKey: next,
      } as any);
    }

    await tx.update(aiWorkflows)
      .set({ currentVersionId: versionId, status: 'PUBLISHED', updatedAt: new Date() } as any)
      .where(eq(aiWorkflows.id, Number(workflow.id)));
  });

  const [after] = await db.select({
    versionId: aiWorkflowVersions.id,
    versionNo: aiWorkflowVersions.versionNo,
    status: aiWorkflowVersions.status,
  }).from(aiWorkflows)
    .innerJoin(aiWorkflowVersions, eq(aiWorkflowVersions.id, aiWorkflows.currentVersionId))
    .where(eq(aiWorkflows.workflowKey, WORKFLOW_KEY))
    .limit(1);
  const [llmNode] = await db.select({
    nodeKey: aiWorkflowNodes.nodeKey,
    maxRetry: aiWorkflowNodes.maxRetry,
  }).from(aiWorkflowNodes)
    .where(and(
      eq(aiWorkflowNodes.versionId, Number(after.versionId)),
      eq(aiWorkflowNodes.nodeKey, 'watchLlm'),
    ))
    .limit(1);
  console.log('PUBLISHED', JSON.stringify({ ...after, watchLlmMaxRetry: llmNode?.maxRetry, limits: definition.limits }, null, 2));
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
