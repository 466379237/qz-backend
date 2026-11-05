import 'dotenv/config';
import { eq, inArray, like } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { generateUuid } from '../src/utils/uuid.js';
import { aiWorkflowRuns, aiWorkflowStepRuns, aiWorkflowRunVars, aiWorkflows } from '../src/db/schema.js';

/**
 * C-C6 PARTIAL 浏览器端用例的数据夹具：
 * 在 stock_eval_v1（workflowId 固定取库里的 currentVersionId）下插入两条只读 run：
 *   - PARTIAL：验证「部分成功」tag
 *   - MYSTERY_STATUS：验证未知状态兜底（原样文案 + info tag，不白屏）
 * 用完 `--cleanup` 删回基线；不触碰任何工作流定义。
 */
const BIZ_PREFIX = 'cc-ui-fixture';

async function main() {
  await initDatabase();
  const db = getDb();
  const cleanup = process.argv.includes('--cleanup');

  const [workflow]: any = await db.select().from(aiWorkflows).where(eq(aiWorkflows.workflowKey, 'stock_eval_v1'));
  if (!workflow) throw new Error('未找到 stock_eval_v1');

  const existing = await db.select({ id: aiWorkflowRuns.id, bizKey: aiWorkflowRuns.bizKey })
    .from(aiWorkflowRuns).where(like(aiWorkflowRuns.bizKey, `${BIZ_PREFIX}%`));
  const existingIds = existing.map((row) => Number(row.id));

  if (cleanup) {
    if (existingIds.length) {
      await db.delete(aiWorkflowRunVars).where(inArray(aiWorkflowRunVars.runId, existingIds));
      await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, existingIds));
      await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, existingIds));
    }
    console.log(`已清理 run: ${existingIds.join(',') || '无'}`);
    return;
  }

  if (existingIds.length) {
    console.log(`夹具已存在 run: ${existingIds.join(',')}（先 --cleanup 再创建）`);
    return;
  }

  const now = new Date();
  const rows = [
    { status: 'PARTIAL', errorCode: 2001, errorMessage: 'C-C 部分成功：批量容器 1 项失败已留 {_error}' },
    { status: 'MYSTERY_STATUS', errorCode: null, errorMessage: '未知状态兜底用例（前端应原样展示）' },
  ];
  for (const [index, row] of rows.entries()) {
    await db.insert(aiWorkflowRuns).values({
      uuid: generateUuid(),
      workflowId: Number(workflow.id),
      versionId: Number(workflow.currentVersionId),
      runNo: `CCUI${now.getTime()}${index}`.slice(0, 40),
      triggerType: 'MANUAL',
      triggerUserId: 1,
      bizKey: `${BIZ_PREFIX}-${index}`,
      status: row.status,
      totalSteps: 0,
      startedAt: now,
      finishedAt: now,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
    } as any);
  }
  const created = await db.select({ id: aiWorkflowRuns.id, status: aiWorkflowRuns.status })
    .from(aiWorkflowRuns).where(like(aiWorkflowRuns.bizKey, `${BIZ_PREFIX}%`));
  console.log(`已创建：${created.map((row) => `#${row.id}/${row.status}`).join(', ')}`);
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
