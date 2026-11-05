import 'dotenv/config';
import jwt from 'jsonwebtoken';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import app from '../src/app.js';
import { initDatabase, getDb } from '../src/config/database.js';
import { CONFIG } from '../src/config/index.js';
import {
  aiWorkflowNodes,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  aiWorkflowVersions,
  aiWorkflows,
  sysConfigs,
} from '../src/db/schema.js';
import { initToolHandlerRegistry, getToolRegistryStatus } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { updateWorkflowConfig } from '../src/modules/ai-workflow/rollout.service.js';

/**
 * E2 发布 / 回滚 / 已发布版本不可变 冒烟
 *
 * 覆盖：
 *   1) 草稿发布 → PUBLISHED + current_version_id 指向它 + enabled 不变；
 *   2) 无草稿再次发布 → NO_DRAFT_TO_PUBLISH（不静默复用旧版本）；
 *   3) 改草稿发 v2 → v1 降级 ARCHIVED、定义逐字未变；
 *   4) 回滚 v1 → 指针回退、v2 变历史、版本总数不增（没复制版本）；
 *   5) 直接改已发布版本（versionId 指向 PUBLISHED/ARCHIVED）→ VERSION_IMMUTABLE；
 *   6) 回滚到 DRAFT → VERSION_NOT_ROLLBACKABLE；
 *   7) 引擎只跑 PUBLISHED：有草稿时执行线上版本；指针被指向 DRAFT 时引擎拒绝；
 *   8) 权限：发布/回滚普通用户 403；
 *   9) 清理并回到基线，灰度三键保持关闭。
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

const TEST_WORKFLOW_KEY = `e2smoke_${Date.now()}`;
const TEST_USER_ID = 1;

function adminToken() {
  return { Authorization: `Bearer ${jwt.sign({ userId: TEST_USER_ID, username: 'smoke', role: 'SUPER_ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' })}` };
}

function userToken() {
  return { Authorization: `Bearer ${jwt.sign({ userId: 2, username: 'normal', role: 'USER' }, CONFIG.jwtSecret, { expiresIn: '1h' })}` };
}

/** start → tool(quote.get) → end */
function definitionV1() {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'tool1', nodeType: 'tool', nodeName: '取行情', handlerKey: 'quote.get', seq: 2, config: { params: { keyword: '600519' } } },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [{ from: 'start', to: 'tool1' }, { from: 'tool1', to: 'end' }],
  };
}

/** start → tool → rule(noop) → end（4 节点，用于 v2） */
function definitionV2() {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'tool1', nodeType: 'tool', nodeName: '取行情', handlerKey: 'quote.get', seq: 2, config: { params: { keyword: '600519' } } },
      { nodeKey: 'r1', nodeType: 'rule', nodeName: '无操作', handlerKey: 'noop', seq: 3 },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 4 },
    ],
    edges: [{ from: 'start', to: 'tool1' }, { from: 'tool1', to: 'r1' }, { from: 'r1', to: 'end' }],
  };
}

/** start → rule(noop) → end（草稿 v3，用于验证引擎只认 PUBLISHED） */
function definitionV3() {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'r1', nodeType: 'rule', nodeName: '无操作', handlerKey: 'noop', seq: 2 },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [{ from: 'start', to: 'r1' }, { from: 'r1', to: 'end' }],
  };
}

async function postJson(path: string, headers: Record<string, string>, body: unknown) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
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

async function counts() {
  const db = getDb();
  const rows = await Promise.all([
    db.select({ c: sql<number>`count(*)` }).from(aiWorkflows),
    db.select({ c: sql<number>`count(*)` }).from(aiWorkflowVersions),
    db.select({ c: sql<number>`count(*)` }).from(aiWorkflowNodes),
    db.select({ c: sql<number>`count(*)` }).from(aiWorkflowRuns),
    db.select({ c: sql<number>`count(*)` }).from(aiWorkflowStepRuns),
  ]);
  return rows.map((r) => Number(r[0]?.c ?? 0));
}

async function versionCount(workflowId: number) {
  const rows = await getDb().select({ c: sql<number>`count(*)` })
    .from(aiWorkflowVersions)
    .where(and(eq(aiWorkflowVersions.workflowId, workflowId), isNull(aiWorkflowVersions.deletedAt)));
  return Number(rows[0]?.c ?? 0);
}

async function main() {
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  const status = getToolRegistryStatus();
  const db = getDb();

  const before = await counts();
  const cfgBefore = await db
    .select({ key: sysConfigs.configKey, value: sysConfigs.configValue })
    .from(sysConfigs)
    .where(sql`${sysConfigs.configKey} in ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_stock_eval_v1_enabled')`);
  const grayBefore = new Map(cfgBefore.map((r) => [r.key, r.value]));
  console.log(`基线计数 [workflows,versions,nodes,runs,steps]=${before.join(',')}`);
  console.log(`基线灰度: ${[...grayBefore.entries()].map(([k, v]) => `${k}=${v}`).join(' | ')}`);

  const createdRunIds: number[] = [];

  // ---------- 1. 建工作流 + 草稿 ----------
  section('1. 新建工作流并保存 start → tool → end 草稿');
  const created = await postJson('/api/v1/ai-workflows/workflows', adminToken(), {
    workflowKey: TEST_WORKFLOW_KEY,
    workflowName: 'E2 发布回滚冒烟',
    description: '冒烟用，跑完清理',
  });
  check(created.status === 200 && created.json.code === 0, `POST /workflows 创建成功（versionId=${created.json?.data?.versionId}）`, created.json);
  const workflowId = Number(created.json?.data?.workflowId);
  const v1Id = Number(created.json?.data?.versionId);

  const saved1 = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: definitionV1(),
    remark: 'E2 v1',
  });
  check(saved1.json?.code === 0 && Number(saved1.json?.data?.versionId) === v1Id, `草稿保存复用 v1（versionId=${saved1.json?.data?.versionId}）`);
  check(saved1.json?.data?.nodeCount === 3, `v1 节点数 3（实际 ${saved1.json?.data?.nodeCount}）`);

  const [wfBeforePublish] = await db
    .select({ currentVersionId: aiWorkflows.currentVersionId, enabled: aiWorkflows.enabled })
    .from(aiWorkflows)
    .where(eq(aiWorkflows.id, workflowId));
  const workflowEnabledBefore = wfBeforePublish?.enabled;
  check(wfBeforePublish?.currentVersionId == null, `发布前 current_version_id 为空（实际 ${wfBeforePublish?.currentVersionId}）`);
  console.log(`        发布前 ai_workflows.enabled=${workflowEnabledBefore}`);

  // ---------- 2. 发布 v1 ----------
  section('2. 发布 v1：DRAFT → PUBLISHED + current_version_id 指向它');
  const published1 = await postJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/publish`, adminToken(), {});
  check(published1.status === 200 && published1.json.code === 0, `发布成功（v${published1.json?.data?.publishedVersionNo}）`, published1.json);
  check(Number(published1.json?.data?.publishedVersionId) === v1Id, `发布版本 id=v1（${published1.json?.data?.publishedVersionId}）`);
  check(published1.json?.data?.archivedVersionNo == null, `首次发布没有旧版本降级（archived=${published1.json?.data?.archivedVersionNo}）`);
  check(published1.json?.data?.enabled === Boolean(workflowEnabledBefore), `发布返回 enabled 原值=${Boolean(workflowEnabledBefore)}（不打开灰度）`);

  const [v1Row] = await db
    .select({ status: aiWorkflowVersions.status, definition: aiWorkflowVersions.definition, publishedAt: aiWorkflowVersions.publishedAt })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, v1Id))
    .limit(1);
  check(v1Row?.status === 'PUBLISHED', `库里 v1 status=PUBLISHED（实际 ${v1Row?.status}）`);
  check(v1Row?.publishedAt != null, 'v1 published_at 已写入');
  const v1DefinitionSnapshot = JSON.stringify(v1Row?.definition);

  const [wfAfterPublish] = await db
    .select({ currentVersionId: aiWorkflows.currentVersionId, enabled: aiWorkflows.enabled, status: aiWorkflows.status })
    .from(aiWorkflows)
    .where(eq(aiWorkflows.id, workflowId));
  check(Number(wfAfterPublish?.currentVersionId) === v1Id, `current_version_id = v1（实际 ${wfAfterPublish?.currentVersionId}）`);
  check(wfAfterPublish?.enabled === workflowEnabledBefore, `ai_workflows.enabled 未变（${wfAfterPublish?.enabled}）——发布 ≠ 打开灰度`);
  check(wfAfterPublish?.status === 'PUBLISHED', `ai_workflows.status=PUBLISHED（实际 ${wfAfterPublish?.status}）`);

  const detail1 = await getJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}`, adminToken());
  const versionItems1: any[] = detail1.json?.data?.versions ?? [];
  check(versionItems1.length === 1, `版本列表 1 条（实际 ${versionItems1.length}）`);
  check(versionItems1[0]?.nodeCount === 3, `版本列表 nodeCount=3（实际 ${versionItems1[0]?.nodeCount}）`);
  check(versionItems1[0]?.isCurrent === true && versionItems1[0]?.rollbackable === true, '版本列表 isCurrent/rollbackable 标记正确');

  // ---------- 3. 无草稿发布 ----------
  section('3. 无草稿时发布：明确报错，不静默复用旧版本');
  const publishedAgain = await postJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/publish`, adminToken(), {});
  check(publishedAgain.json?.code === 2001, `无草稿发布被拒 code=2001（实际 ${publishedAgain.json?.code}）`);
  check(String(publishedAgain.json?.message ?? '').includes('NO_DRAFT_TO_PUBLISH'), `报错含 NO_DRAFT_TO_PUBLISH`);
  console.log(`        报错原文: ${publishedAgain.json?.message}`);
  check(await versionCount(workflowId) === 1, `被拒后版本总数仍为 1（实际 ${await versionCount(workflowId)}）`);
  const [wfAfterReject] = await db
    .select({ currentVersionId: aiWorkflows.currentVersionId })
    .from(aiWorkflows)
    .where(eq(aiWorkflows.id, workflowId));
  check(Number(wfAfterReject?.currentVersionId) === v1Id, `被拒后 current_version_id 未动（${wfAfterReject?.currentVersionId}）`);

  // ---------- 4. 改草稿发 v2 ----------
  section('4. 再改草稿发布 v2：v1 降级为 ARCHIVED 且定义逐字未变');
  const saved2 = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: definitionV2(),
    remark: 'E2 v2',
  });
  check(saved2.json?.code === 0, `保存新草稿成功（versionNo=${saved2.json?.data?.versionNo}）`);
  const v2Id = Number(saved2.json?.data?.versionId);
  const v2DefinitionSnapshot = JSON.stringify((await db.select({ definition: aiWorkflowVersions.definition }).from(aiWorkflowVersions).where(eq(aiWorkflowVersions.id, v2Id)).limit(1))[0]?.definition);
  check(Number(saved2.json?.data?.versionNo) === 2, `草稿版本号=2（实际 ${saved2.json?.data?.versionNo}）`);
  check(await versionCount(workflowId) === 2, `版本总数=2（实际 ${await versionCount(workflowId)}）`);

  const published2 = await postJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/publish`, adminToken(), {});
  check(published2.json?.code === 0, `发布 v2 成功`);
  check(Number(published2.json?.data?.archivedVersionId) === v1Id && published2.json?.data?.archivedVersionNo === 1, `v1 被降级（archived v${published2.json?.data?.archivedVersionNo}）`);
  check(Number(published2.json?.data?.currentVersionId) === v2Id, `current_version_id=v2（${published2.json?.data?.currentVersionId}）`);
  check(published2.json?.data?.enabled === Boolean(workflowEnabledBefore), `发布 v2 后 enabled 仍为 ${Boolean(workflowEnabledBefore)}`);

  const [v1AfterV2] = await db
    .select({ status: aiWorkflowVersions.status, definition: aiWorkflowVersions.definition })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, v1Id))
    .limit(1);
  const [v2Row] = await db
    .select({ status: aiWorkflowVersions.status })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, v2Id))
    .limit(1);
  check(v1AfterV2?.status === 'ARCHIVED', `v1 降级为 ARCHIVED（实际 ${v1AfterV2?.status}）`);
  check(v2Row?.status === 'PUBLISHED', `v2 状态 PUBLISHED（实际 ${v2Row?.status}）`);
  check(JSON.stringify(v1AfterV2?.definition) === v1DefinitionSnapshot, 'v1 定义逐字未变（JSON 全等）');
  check((await db.select({ status: aiWorkflowVersions.status }).from(aiWorkflowVersions).where(and(eq(aiWorkflowVersions.workflowId, workflowId), eq(aiWorkflowVersions.status, 'PUBLISHED')))).length === 1, '同一工作流只有 1 个 PUBLISHED（语义不歧义）');

  const detail2 = await getJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}`, adminToken());
  const v1Item = (detail2.json?.data?.versions ?? []).find((v: any) => Number(v.id) === v1Id);
  const v2Item = (detail2.json?.data?.versions ?? []).find((v: any) => Number(v.id) === v2Id);
  check(v1Item?.status === 'ARCHIVED' && v1Item?.rollbackable === true && v1Item?.isCurrent === false, 'v1 列表项：历史/可回滚/非当前');
  check(v2Item?.status === 'PUBLISHED' && v2Item?.isCurrent === true && v2Item?.nodeCount === 4, `v2 列表项：当前 + 节点 4（实际 ${v2Item?.nodeCount}）`);

  // ---------- 5. 回滚 v1 ----------
  section('5. 回滚到 v1：只切指针，版本总数不增');
  const countBeforeRollback = await versionCount(workflowId);
  const rolled = await postJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/rollback`, adminToken(), { versionId: v1Id });
  check(rolled.json?.code === 0, `回滚成功`, rolled.json);
  check(Number(rolled.json?.data?.fromVersionId) === v2Id && rolled.json?.data?.fromVersionNo === 2, `回滚前线上是 v2（from=v${rolled.json?.data?.fromVersionNo}）`);
  check(Number(rolled.json?.data?.currentVersionId) === v1Id, `回滚后 current_version_id=v1（${rolled.json?.data?.currentVersionId}）`);
  check(rolled.json?.data?.versionCount === countBeforeRollback, `版本总数不变（${rolled.json?.data?.versionCount} → ${await versionCount(workflowId)}）`);
  check(rolled.json?.data?.enabled === Boolean(workflowEnabledBefore), `回滚后 enabled 仍为 ${Boolean(workflowEnabledBefore)}`);

  const [v1AfterRollback] = await db
    .select({ status: aiWorkflowVersions.status, definition: aiWorkflowVersions.definition, publishedAt: aiWorkflowVersions.publishedAt })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, v1Id))
    .limit(1);
  const [v2AfterRollback] = await db
    .select({ status: aiWorkflowVersions.status })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, v2Id))
    .limit(1);
  check(v1AfterRollback?.status === 'PUBLISHED', `v1 状态回到 PUBLISHED（实际 ${v1AfterRollback?.status}）`);
  check(v2AfterRollback?.status === 'ARCHIVED', `v2 变为历史 ARCHIVED（实际 ${v2AfterRollback?.status}）`);
  check(JSON.stringify(v1AfterRollback?.definition) === v1DefinitionSnapshot, '回滚没有改 v1 定义');
  check(v1AfterRollback?.publishedAt != null, 'v1 保留首次发布 published_at（可审计）');
  check(await versionCount(workflowId) === countBeforeRollback, `回滚未复制版本（${await versionCount(workflowId)} 条）`);

  // ---------- 6. 不可变性 ----------
  section('6. 已发布版本不可改：草稿保存路径显式拒绝');
  const writeArchived = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    versionId: v2Id,
    definition: definitionV2(),
  });
  check(writeArchived.json?.code === 2001, `写 ARCHIVED 版本被拒 code=2001（实际 ${writeArchived.json?.code}）`);
  check(String(writeArchived.json?.message ?? '').includes('VERSION_IMMUTABLE'), '报错含 VERSION_IMMUTABLE');
  console.log(`        报错原文: ${writeArchived.json?.message}`);

  const writePublished = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    versionId: v1Id,
    definition: definitionV1(),
  });
  check(writePublished.json?.code === 2001, `写 PUBLISHED 版本被拒 code=2001（实际 ${writePublished.json?.code}）`);
  check(String(writePublished.json?.message ?? '').includes('VERSION_IMMUTABLE'), '报错含 VERSION_IMMUTABLE');
  console.log(`        报错原文: ${writePublished.json?.message}`);

  const [v2DefinitionAfterReject] = await db
    .select({ definition: aiWorkflowVersions.definition, definitionHash: aiWorkflowVersions.definitionHash })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, v2Id))
    .limit(1);
  check(JSON.stringify(v2DefinitionAfterReject?.definition) === v2DefinitionSnapshot, '被拒后 v2 定义逐字未变');
  check(await versionCount(workflowId) === countBeforeRollback, `被拒后版本总数不变（${await versionCount(workflowId)}）`);

  // ---------- 7. 权限 ----------
  section('7. 权限：发布 / 回滚仅 SUPER_ADMIN');
  const publishForbidden = await postJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/publish`, userToken(), {});
  check(publishForbidden.status === 403 && publishForbidden.json?.code === 1004, `普通用户发布 403/1004（实际 ${publishForbidden.status}/${publishForbidden.json?.code}）`);
  const rollbackForbidden = await postJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/rollback`, userToken(), { versionId: v2Id });
  check(rollbackForbidden.status === 403 && rollbackForbidden.json?.code === 1004, `普通用户回滚 403/1004（实际 ${rollbackForbidden.status}/${rollbackForbidden.json?.code}）`);

  // ---------- 8. 引擎只认 PUBLISHED ----------
  section('8. 引擎只认 PUBLISHED：草稿不生效，指针指向 DRAFT 时拒绝执行');
  const saved3 = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: definitionV3(),
    remark: 'E2 v3 draft（不得被引擎执行）',
  });
  check(saved3.json?.code === 0 && saved3.json?.data?.versionNo === 3, `新草稿 v3 保存成功（versionNo=${saved3.json?.data?.versionNo}）`);
  const v3Id = Number(saved3.json?.data?.versionId);
  check(Number((await db.select({ currentVersionId: aiWorkflows.currentVersionId }).from(aiWorkflows).where(eq(aiWorkflows.id, workflowId)))[0]?.currentVersionId) === v1Id, '存草稿后 current_version_id 仍为 v1');

  let runError: any = null;
  try {
    await runWorkflow({ workflowKey: TEST_WORKFLOW_KEY, userId: TEST_USER_ID, input: { keyword: '600519' } });
  } catch (error: any) {
    runError = error;
  }
  const [latestRun] = await db
    .select({ id: aiWorkflowRuns.id, versionId: aiWorkflowRuns.versionId, status: aiWorkflowRuns.status })
    .from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.workflowId, workflowId))
    .orderBy(desc(aiWorkflowRuns.id))
    .limit(1);
  if (latestRun) createdRunIds.push(Number(latestRun.id));
  check(Number(latestRun?.versionId) === v1Id, `引擎执行的是 PUBLISHED v1（实际 versionId=${latestRun?.versionId}），不是草稿 v3=${v3Id}`);
  check(!String(runError?.message ?? '').includes('只执行 PUBLISHED'), `执行未因草稿被版本校验拦截（run status=${latestRun?.status}）`, runError?.message);

  // 回滚到 DRAFT 必须被拒
  const rollbackDraft = await postJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/rollback`, adminToken(), { versionId: v3Id });
  check(rollbackDraft.json?.code === 2001, `回滚到 DRAFT 被拒 code=2001（实际 ${rollbackDraft.json?.code}）`);
  check(String(rollbackDraft.json?.message ?? '').includes('VERSION_NOT_ROLLBACKABLE'), '报错含 VERSION_NOT_ROLLBACKABLE');
  console.log(`        报错原文: ${rollbackDraft.json?.message}`);

  // 人为把指针指向 DRAFT，引擎必须拒绝（证明加载层还有一道校验）
  await db.update(aiWorkflows).set({ currentVersionId: v3Id }).where(eq(aiWorkflows.id, workflowId));
  let driftError: any = null;
  try {
    await runWorkflow({ workflowKey: TEST_WORKFLOW_KEY, userId: TEST_USER_ID, input: {} });
  } catch (error: any) {
    driftError = error;
  }
  check(driftError !== null, '指针指向 DRAFT 时引擎拒绝执行');
  check(String(driftError?.message ?? '').includes('只执行 PUBLISHED'), `报错含「只执行 PUBLISHED」（${driftError?.message}）`);
  console.log(`        报错原文: ${driftError?.message}`);
  await db.update(aiWorkflows).set({ currentVersionId: v1Id }).where(eq(aiWorkflows.id, workflowId));

  // ---------- 9. 清理 ----------
  section('9. 清理测试数据并恢复灰度');
  await updateWorkflowConfig('ai_workflow_enabled', 'false');
  await updateWorkflowConfig('ai_workflow_rollout_user_ids', '');
  await updateWorkflowConfig('ai_workflow_stock_eval_v1_enabled', 'false');

  const testVersions = await db
    .select({ id: aiWorkflowVersions.id })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.workflowId, workflowId));
  for (const v of testVersions) {
    await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, Number(v.id)));
  }
  await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, createdRunIds.length ? createdRunIds : [-1]));
  await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, workflowId));
  await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.workflowId, workflowId));
  await db.delete(aiWorkflows).where(eq(aiWorkflows.id, workflowId));

  const cfgAfter = await db
    .select({ key: sysConfigs.configKey, value: sysConfigs.configValue })
    .from(sysConfigs)
    .where(sql`${sysConfigs.configKey} in ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_stock_eval_v1_enabled')`);
  const grayAfter = new Map(cfgAfter.map((r) => [r.key, r.value]));
  check(grayAfter.get('ai_workflow_enabled') === 'false', `ai_workflow_enabled=false（实际 ${grayAfter.get('ai_workflow_enabled')}）`);
  check((grayAfter.get('ai_workflow_rollout_user_ids') ?? '') === '', `rollout_user_ids 为空（实际 ${grayAfter.get('ai_workflow_rollout_user_ids')}）`);
  check(grayAfter.get('ai_workflow_stock_eval_v1_enabled') === 'false', `stock_eval_v1_enabled=false（实际 ${grayAfter.get('ai_workflow_stock_eval_v1_enabled')}）`);

  const after = await counts();
  console.log(`清理前 [workflows,versions,nodes,runs,steps]=${before.join(',')}`);
  console.log(`清理后 [workflows,versions,nodes,runs,steps]=${after.join(',')}`);
  check(JSON.stringify(after) === JSON.stringify(before), '计数回到基线（测试数据清理干净）', { before, after });

  // ---------- 10. 门禁 ----------
  section('10. 只读工具门禁（新增发布/回滚接口后仍生效）');
  check(gate.ok, `启动门禁通过：登记 ${status.handlerKeys.length} 条，异常 ${gate.offending.length} 条`);
  const aiToolsRows = await db.select({ c: sql<number>`count(*)` }).from(sql`ai_tools`);
  check(Number(aiToolsRows[0]?.c ?? 0) === 12, `ai_tools 仍 12 条（实际 ${aiToolsRows[0]?.c}），写接口未登记`);

  console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
  console.log(`（本次测试工作流 ${TEST_WORKFLOW_KEY} 已清理）`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
