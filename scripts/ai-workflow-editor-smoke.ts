import 'dotenv/config';
import jwt from 'jsonwebtoken';
import { and, eq, isNull, sql } from 'drizzle-orm';
import app from '../src/app.js';
import { initDatabase, getDb } from '../src/config/database.js';
import { CONFIG } from '../src/config/index.js';
import {
  aiWorkflowNodes,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  aiWorkflowVersions,
  aiWorkflows,
  aiTools,
  sysConfigs,
} from '../src/db/schema.js';
import { stockEvalService } from '../src/modules/data-analysis/providers/business/stockEval.provider.js';
import { updateWorkflowConfig, STOCK_EVAL_WORKFLOW_KEY } from '../src/modules/ai-workflow/rollout.service.js';
import { initToolHandlerRegistry, getToolRegistryStatus } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';

/**
 * E1 画布与草稿冒烟（编辑器写接口 + 草稿隔离验证）
 *
 * 覆盖：
 *   1) GET /meta 返回节点闭集与 config 白名单（与引擎同一份常量）；
 *   2) POST /workflows + PUT /workflows/:key/draft 保存 start→tool→end，库里节点/边与定义一致；
 *   3) 草稿保存前拦住双出边 / 环 / expression / 未登记 tool_key；
 *   4) 写接口仅 SUPER_ADMIN（普通用户 403）；
 *   5) 草稿不影响线上：current_version_id 不变、只有草稿的工作流引擎拒绝执行、灰度开时引擎跑 PUBLISHED；
 *   6) 清理测试数据并给出前后计数。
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

const TEST_WORKFLOW_KEY = `e1smoke_${Date.now()}`;
const TEST_USER_ID = 1;
const KEYWORD = '600519';

function adminToken() {
  return { Authorization: `Bearer ${jwt.sign({ userId: TEST_USER_ID, username: 'smoke', role: 'SUPER_ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' })}` };
}

function userToken() {
  return { Authorization: `Bearer ${jwt.sign({ userId: 2, username: 'normal', role: 'USER' }, CONFIG.jwtSecret, { expiresIn: '1h' })}` };
}

/** start → tool → end */
function sampleDefinition() {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'tool1', nodeType: 'tool', nodeName: '取行情', handlerKey: 'quote.get', seq: 2, config: { params: { stockCode: '600519' } } },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [{ from: 'start', to: 'tool1' }, { from: 'tool1', to: 'end' }],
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

async function main() {
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  const status = getToolRegistryStatus();

  const db = getDb();
  const [publishedWorkflow] = await db
    .select()
    .from(aiWorkflows)
    .where(and(eq(aiWorkflows.workflowKey, STOCK_EVAL_WORKFLOW_KEY), isNull(aiWorkflows.deletedAt)))
    .limit(1);
  if (!publishedWorkflow) throw new Error(`缺少工作流 ${STOCK_EVAL_WORKFLOW_KEY}`);
  const publishedVersionId = Number(publishedWorkflow.currentVersionId);
  const [publishedVersion] = await db
    .select()
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, publishedVersionId))
    .limit(1);
  const publishedNodeCount = Number((publishedVersion?.definition as any)?.nodes?.length ?? 0);
  const before = await counts();
  console.log(`基线计数 [workflows,versions,nodes,runs,steps]=${before.join(',')}；PUBLISHED 版本=${publishedVersionId}（节点 ${publishedNodeCount}）`);

  const createdRunIds: number[] = [];

  // ---------- 1. meta ----------
  section('1. GET /meta（节点闭集 + config 白名单 + 可用工具）');
  const metaRes = await app.request('/api/v1/ai-workflows/meta', { headers: adminToken() });
  const meta: any = await metaRes.json();
  check(metaRes.status === 200 && meta.code === 0, 'GET /meta 200 + code=0');
  // C-C 新增 batch、C-F 新增 approval 后闭集扩为 9 种，断言需与 WORKFLOW_NODE_TYPES 保持同步
  check(JSON.stringify(meta?.data?.nodeTypes) === JSON.stringify(['start', 'llm', 'rule', 'tool', 'validate', 'branch', 'batch', 'approval', 'end']), `节点闭集 9 种（${meta?.data?.nodeTypes?.join(',')}）`);
  check(JSON.stringify(meta?.data?.configKeys?.batch) === JSON.stringify(['sourceVar', 'itemVar', 'concurrency', 'onItemError', 'aggregate', 'maxItems']), `batch 节点 config 白名单（${meta?.data?.configKeys?.batch?.join(',')}）`);
  check((meta?.data?.forbiddenConfigKeys ?? []).includes('expression'), '禁用字段含 expression');
  check((meta?.data?.ruleHandlers ?? []).length > 0, `rule handler ${meta?.data?.ruleHandlers?.length} 个`);
  check((meta?.data?.toolKeys ?? []).length === 12, `可用 tool_key ${meta?.data?.toolKeys?.length} 个（应为 12）`);
  check(JSON.stringify(meta?.data?.configKeys?.tool) === JSON.stringify(['params']), `tool 节点 config 仅允许 params（${meta?.data?.configKeys?.tool?.join(',')}）`);

  // ---------- 2. 新建 + 保存草稿 ----------
  section('2. 新建工作流并保存 start → tool → end 草稿');
  const created = await postJson('/api/v1/ai-workflows/workflows', adminToken(), {
    workflowKey: TEST_WORKFLOW_KEY,
    workflowName: 'E1 画布冒烟',
    description: '冒烟用，跑完清理',
  });
  check(created.status === 200 && created.json.code === 0, `POST /workflows 创建成功（versionId=${created.json?.data?.versionId}）`, created.json);
  const workflowId = Number(created.json?.data?.workflowId);
  const firstVersionId = Number(created.json?.data?.versionId);

  const saved = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: sampleDefinition(),
    remark: 'E1 smoke',
  });
  check(saved.status === 200 && saved.json.code === 0, 'PUT /draft 保存成功');
  check(saved.json?.data?.action === 'updated' && Number(saved.json?.data?.versionId) === firstVersionId, `复用同一草稿版本（action=${saved.json?.data?.action}, versionId=${saved.json?.data?.versionId}）`);
  check(saved.json?.data?.nodeCount === 3 && saved.json?.data?.edgeCount === 2, `返回 nodes=3/edges=2（实际 ${saved.json?.data?.nodeCount}/${saved.json?.data?.edgeCount}）`);

  const nodeRows = await db
    .select({ nodeKey: aiWorkflowNodes.nodeKey, nodeType: aiWorkflowNodes.nodeType, nextNodeKey: aiWorkflowNodes.nextNodeKey })
    .from(aiWorkflowNodes)
    .where(eq(aiWorkflowNodes.versionId, firstVersionId));
  check(nodeRows.length === 3, `库里节点 3 条（实际 ${nodeRows.length}）`);
  check(JSON.stringify(nodeRows.sort((a, b) => a.nodeKey.localeCompare(b.nodeKey)).map((n) => n.nodeType)) === JSON.stringify(['end', 'start', 'tool']), `节点类型落库正确（${nodeRows.map((n) => n.nodeType).join(',')}）`);
  check(nodeRows.find((n) => n.nodeKey === 'start')?.nextNodeKey === 'tool1', `start 的 next_node_key=tool1（实际 ${nodeRows.find((n) => n.nodeKey === 'start')?.nextNodeKey}）`);

  const [versionRow] = await db
    .select({ definition: aiWorkflowVersions.definition, status: aiWorkflowVersions.status, versionNo: aiWorkflowVersions.versionNo })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, firstVersionId))
    .limit(1);
  const edgeCount = ((versionRow?.definition as any)?.edges ?? []).length;
  check(versionRow?.status === 'DRAFT' && edgeCount === 2, `版本 status=DRAFT 且 definition 落 2 条边（status=${versionRow?.status}, edges=${edgeCount}）`);

  const [wfAfterSave] = await db
    .select({ currentVersionId: aiWorkflows.currentVersionId })
    .from(aiWorkflows)
    .where(eq(aiWorkflows.id, workflowId));
  check(wfAfterSave?.currentVersionId == null, `新建工作流 current_version_id 仍为空（未发布，实际 ${wfAfterSave?.currentVersionId}）`);

  // 二次覆盖：删掉 tool 节点，确认节点表整版重写无残留
  const overwritten = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'end', nodeType: 'end', seq: 2 },
      ],
      edges: [{ from: 'start', to: 'end' }],
    },
  });
  const rowsAfter = await db
    .select({ nodeKey: aiWorkflowNodes.nodeKey })
    .from(aiWorkflowNodes)
    .where(eq(aiWorkflowNodes.versionId, firstVersionId));
  check(overwritten.json?.data?.nodeCount === 2 && rowsAfter.length === 2, `二次覆盖后节点表无残留（nodes=${rowsAfter.length}）`);

  // ---------- 3. 保存前拦截 ----------
  section('3. 保存前拦截（双出边 / 成环 / expression / 未登记 tool_key）');
  const doubleEdge = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'r1', nodeType: 'rule', handlerKey: 'noop', seq: 2 },
        { nodeKey: 'r2', nodeType: 'rule', handlerKey: 'noop', seq: 3 },
        { nodeKey: 'end', nodeType: 'end', seq: 4 },
      ],
      edges: [
        { from: 'start', to: 'r1' }, { from: 'r1', to: 'r2' },
        { from: 'r1', to: 'end' }, { from: 'r2', to: 'end' },
      ],
    },
  });
  check(doubleEdge.json?.code === 2001, `双出边被拒 code=2001（实际 ${doubleEdge.json?.code}）`);
  check(String(doubleEdge.json?.message ?? '').includes('条出边'), `双出边报错文案（${doubleEdge.json?.message}）`);
  console.log(`        报错原文: ${doubleEdge.json?.message}`);

  const cycle = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'r1', nodeType: 'rule', handlerKey: 'noop', seq: 2 },
        { nodeKey: 'r2', nodeType: 'rule', handlerKey: 'noop', seq: 3 },
        { nodeKey: 'end', nodeType: 'end', seq: 4 },
      ],
      edges: [
        { from: 'start', to: 'r1' }, { from: 'r1', to: 'r2' }, { from: 'r2', to: 'r1' },
      ],
    },
  });
  check(cycle.json?.code === 2001, `成环被拒 code=2001（实际 ${cycle.json?.code}）`);
  check(String(cycle.json?.message ?? '').includes('检测到环'), `成环报错文案（${cycle.json?.message}）`);
  console.log(`        报错原文: ${cycle.json?.message}`);

  const expression = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'r1', nodeType: 'rule', handlerKey: 'noop', seq: 2, config: { expression: 'price > 100' } },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'r1' }, { from: 'r1', to: 'end' }],
    },
  });
  check(expression.json?.code === 2001, `expression 被拒 code=2001（实际 ${expression.json?.code}）`);
  check(String(expression.json?.message ?? '').includes('INVALID_DEFINITION'), `报错含 INVALID_DEFINITION（${expression.json?.message}）`);
  console.log(`        报错原文: ${expression.json?.message}`);

  const badTool = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'tool1', nodeType: 'tool', handlerKey: 'fake.tool', seq: 2, config: { params: {} } },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [{ from: 'start', to: 'tool1' }, { from: 'tool1', to: 'end' }],
    },
  });
  check(badTool.json?.code === 2001, `未登记 tool_key 被拒 code=2001（实际 ${badTool.json?.code}）`);
  check(String(badTool.json?.message ?? '').includes('未登记的'), `未登记工具报错文案（${badTool.json?.message}）`);

  // 拦截后库里仍是上一份合法草稿（start→end 2 节点）
  const rowsAfterReject = await db
    .select({ nodeKey: aiWorkflowNodes.nodeKey })
    .from(aiWorkflowNodes)
    .where(eq(aiWorkflowNodes.versionId, firstVersionId));
  check(rowsAfterReject.length === 2, `被拒请求未写入库（节点仍 ${rowsAfterReject.length} 条）`);

  // ---------- 4. 权限 ----------
  section('4. 权限：写接口仅 SUPER_ADMIN');
  const forbidden = await putJson(`/api/v1/ai-workflows/workflows/${TEST_WORKFLOW_KEY}/draft`, userToken(), { definition: sampleDefinition() });
  check(forbidden.status === 403 && forbidden.json?.code === 1004, `普通用户保存 403/1004（实际 ${forbidden.status}/${forbidden.json?.code}）`);
  const forbidCreate = await postJson('/api/v1/ai-workflows/workflows', userToken(), { workflowKey: 'nope_x', workflowName: 'x' });
  check(forbidCreate.status === 403, `普通用户新建 403（实际 ${forbidCreate.status}）`);

  // ---------- 5. 草稿不影响线上 ----------
  section('5. 草稿隔离：引擎只认 PUBLISHED');
  // 5.1 只有草稿、未发布的工作流，引擎直接拒绝执行
  let noPublishError: any = null;
  try {
    await runWorkflow({ workflowKey: TEST_WORKFLOW_KEY, userId: TEST_USER_ID, input: { keyword: KEYWORD } });
  } catch (error: any) {
    noPublishError = error;
  }
  check(noPublishError !== null, '未发布工作流引擎拒绝执行');
  check(String(noPublishError?.message ?? '').includes('未设置当前版本'), `报错为「未设置当前版本」（${noPublishError?.message}）`);

  // 5.2 对 stock_eval_v1 存一份「start→end」草稿，PUBLISHED 应保持不变
  const draftOnProd = await putJson(`/api/v1/ai-workflows/workflows/${STOCK_EVAL_WORKFLOW_KEY}/draft`, adminToken(), {
    definition: {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'end', nodeType: 'end', seq: 2 },
      ],
      edges: [{ from: 'start', to: 'end' }],
    },
    remark: 'E1 草稿隔离验证',
  });
  check(draftOnProd.json?.code === 0, `stock_eval_v1 草稿保存成功（versionNo=${draftOnProd.json?.data?.versionNo}）`);
  const draftVersionId = Number(draftOnProd.json?.data?.versionId);

  const [prodAfter] = await db
    .select({ currentVersionId: aiWorkflows.currentVersionId })
    .from(aiWorkflows)
    .where(eq(aiWorkflows.id, Number(publishedWorkflow.id)));
  check(Number(prodAfter?.currentVersionId) === publishedVersionId, `current_version_id 未变（${prodAfter?.currentVersionId}）`);

  const [prodVersionAfter] = await db
    .select({ definition: aiWorkflowVersions.definition })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, publishedVersionId))
    .limit(1);
  check(Number((prodVersionAfter?.definition as any)?.nodes?.length ?? 0) === publishedNodeCount, `PUBLISHED 定义节点数未变（${(prodVersionAfter?.definition as any)?.nodes?.length}）`);
  const [draftRow] = await db
    .select({ definition: aiWorkflowVersions.definition })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.id, draftVersionId))
    .limit(1);
  check(Number((draftRow?.definition as any)?.nodes?.length ?? 0) === 2, `草稿节点数=2（${(draftRow?.definition as any)?.nodes?.length}），与 PUBLISHED 明显不同`);

  // 5.3 灰度关 → legacy
  await updateWorkflowConfig('ai_workflow_enabled', 'false');
  const runsBeforeLegacy = await db.select({ c: sql<number>`count(*)` }).from(aiWorkflowRuns);
  const legacy: any = await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
  const runsAfterLegacy = await db.select({ c: sql<number>`count(*)` }).from(aiWorkflowRuns);
  check(Number(runsAfterLegacy[0]?.c ?? 0) === Number(runsBeforeLegacy[0]?.c ?? 0), `灰度关：不产生 run（+${Number(runsAfterLegacy[0]?.c ?? 0) - Number(runsBeforeLegacy[0]?.c ?? 0)}）`);
  check(legacy?.workflowRunId === undefined, '灰度关：响应走 legacy（无 workflowRunId）');

  // 5.4 临时开灰度 → 引擎实际执行 PUBLISHED 版本
  await updateWorkflowConfig('ai_workflow_enabled', 'true');
  await updateWorkflowConfig('ai_workflow_rollout_user_ids', String(TEST_USER_ID));
  await updateWorkflowConfig('ai_workflow_stock_eval_v1_enabled', 'true');
  const wfResult: any = await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
  const runId = Number(wfResult?.workflowRunId ?? 0);
  if (runId) createdRunIds.push(runId);
  const [runRow] = await db
    .select({ versionId: aiWorkflowRuns.versionId, status: aiWorkflowRuns.status, totalSteps: aiWorkflowRuns.totalSteps })
    .from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.id, runId))
    .limit(1);
  check(Number(runRow?.versionId) === publishedVersionId, `引擎跑的是 PUBLISHED 版本 ${publishedVersionId}（实际 ${runRow?.versionId}）`);
  check(Number(runRow?.totalSteps) === publishedNodeCount, `步数=7 与 PUBLISHED 节点数一致（实际 ${runRow?.totalSteps}）`);
  check(runRow?.status === 'SUCCESS', `run SUCCESS（实际 ${runRow?.status}）`);

  // 恢复灰度关
  await updateWorkflowConfig('ai_workflow_enabled', 'false');
  await updateWorkflowConfig('ai_workflow_rollout_user_ids', '');
  await updateWorkflowConfig('ai_workflow_stock_eval_v1_enabled', 'false');
  const cfgRows = await db
    .select({ configKey: sysConfigs.configKey, configValue: sysConfigs.configValue })
    .from(sysConfigs)
    .where(sql`${sysConfigs.configKey} in ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_stock_eval_v1_enabled')`);
  const cfgMap = new Map(cfgRows.map((r) => [r.configKey, r.configValue]));
  check(
    cfgMap.get('ai_workflow_enabled') === 'false'
      && (cfgMap.get('ai_workflow_rollout_user_ids') ?? '') === ''
      && cfgMap.get('ai_workflow_stock_eval_v1_enabled') === 'false',
    `灰度开关已恢复为关（${[...cfgMap.entries()].map(([k, v]) => `${k}=${v}`).join(' | ')}）`,
  );

  // ---------- 6. 清理 ----------
  section('6. 清理测试数据');
  // 测试工作流：删节点（所有版本）→ 删版本 → 删工作流
  const testVersions = await db
    .select({ id: aiWorkflowVersions.id })
    .from(aiWorkflowVersions)
    .where(eq(aiWorkflowVersions.workflowId, workflowId));
  for (const v of testVersions) {
    await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, Number(v.id)));
  }
  await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.workflowId, workflowId));
  await db.delete(aiWorkflows).where(eq(aiWorkflows.id, workflowId));
  // stock_eval_v1 草稿
  await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, draftVersionId));
  await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.id, draftVersionId));
  // 本轮 run / trace
  for (const id of createdRunIds) {
    await db.delete(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, id));
    await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, id));
  }

  const after = await counts();
  console.log(`清理前 [workflows,versions,nodes,runs,steps]=${before.join(',')}`);
  console.log(`清理后 [workflows,versions,nodes,runs,steps]=${after.join(',')}`);
  check(JSON.stringify(after) === JSON.stringify(before), '计数回到基线（测试数据清理干净）', { before, after });

  // ---------- 7. 门禁 ----------
  section('7. 只读工具门禁（新增写接口后仍生效）');
  check(gate.ok, `启动门禁通过：登记 ${status.handlerKeys.length} 条，异常 ${gate.offending.length} 条`);
  check(status.handlerKeys.length === 12, `登记 12 条（实际 ${status.handlerKeys.length}）`);
  const aiToolsRows = await db.select({ c: sql<number>`count(*)` }).from(sql`ai_tools`);
  check(Number(aiToolsRows[0]?.c ?? 0) === 12, `ai_tools 仍 12 条（实际 ${aiToolsRows[0]?.c}），写接口未登记进注册表`);

  console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
  console.log(`（本次测试工作流 ${TEST_WORKFLOW_KEY} 已清理）`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
