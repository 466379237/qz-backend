import 'dotenv/config';
import jwt from 'jsonwebtoken';
import { and, eq, inArray, sql } from 'drizzle-orm';
import app from '../src/app.js';
import { initDatabase, getDb } from '../src/config/database.js';
import { CONFIG } from '../src/config/index.js';
import {
  aiPromptAssets,
  aiPromptAssetVersions,
  aiWorkflowApprovals,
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
import { aiModeService } from '../src/modules/data-analysis/providers/aiMode.provider.js';

/**
 * C-F prompt 提示词资产库实测
 *
 * 覆盖（对应验收要求）：
 *   1) 建资产业（v1）→ 工作流用 promptAssetKey 引用并跑通，step trace 记录版本号；
 *   2) 改内容生成 v2（旧版本不覆盖）→ 再跑一次用 v2；
 *   3) 查第一次 run 的 trace 仍指向 v1（版本事实不可变）；
 *   4) 变量缺失 → 明确报错 PROMPT_VAR_MISSING，不静默拼空串；
 *   5) 资产停用 → 明确报错 PROMPT_ASSET_DISABLED；重新启用可恢复；
 *   6) 不引用资产的 llm 节点行为完全不变（input 原样、prompt 版本列为 NULL）；
 *   7) M1 三条链路 definition hash / enabled / current_version_id 未变；ai_tools 仍 12 条。
 *
 * 说明：LLM 调用统一用桩替换 aiModeService.run，避免真实模型费用与网络抖动；
 * 断言的输入文本是 llm 节点真正传给 provider 的 dto.input，即提示词渲染结果。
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

const TS = Date.now();
const USER_ID = 1;
const ASSET_KEY = `cfprompt_${TS}`;
const WORKFLOW_KEY = `cfprompt_wf_${TS}`;
const LEGACY_WORKFLOW_KEY = `cfprompt_legacy_${TS}`;

/** M1 三条业务链路：本轮绝不允许改动（hashes / enabled / current_version_id 逐字段比对） */
const M1_CHAINS = [
  { key: 'stock_eval_v1', versionId: 55 },
  { key: 'investment_event_v1', versionId: 299 },
  { key: 'hotspot_weekly_review_v1', versionId: 362 },
];

const adminToken = {
  Authorization: `Bearer ${jwt.sign({ userId: USER_ID, username: 'smoke', role: 'SUPER_ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' })}`,
};

const V1_CONTENT = '只输出 JSON：{"echo":"{{stockCode}}","tag":"{{tag}}","rev":1}';
const V2_CONTENT = '只输出 JSON：{"echo":"{{stockCode}}","tag":"{{tag}}","rev":2}';
const V1_VARIABLES = ['stockCode', 'tag'];

function definition(promptAssetKey: string | null, input?: string) {
  const llmConfig: Record<string, any> = { modeId: 1, modelId: 1 };
  if (promptAssetKey) llmConfig.promptAssetKey = promptAssetKey;
  if (input !== undefined) llmConfig.input = input;
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'llm1', nodeType: 'llm', nodeName: '生成', seq: 2, config: llmConfig },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [
      { from: 'start', to: 'llm1' },
      { from: 'llm1', to: 'end' },
    ],
  };
}

async function postJson(path: string, body?: unknown) {
  const res = await app.request(path, {
    method: 'POST',
    headers: { ...adminToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, json: await res.json() as any };
}

async function putJson(path: string, body: unknown) {
  const res = await app.request(path, {
    method: 'PUT',
    headers: { ...adminToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as any };
}

async function getJson(path: string) {
  const res = await app.request(path, { headers: adminToken });
  return { status: res.status, json: await res.json() as any };
}

/** 建一个只读冒烟用的已发布工作流 */
async function createPublishedWorkflow(workflowKey: string, def: Record<string, any>) {
  const created = await postJson('/api/v1/ai-workflows/workflows', {
    workflowKey,
    workflowName: `C-F prompt 实测 ${workflowKey}`,
    description: 'prompt 实测用，跑完清理',
  });
  if (created.json?.code !== 0) throw new Error(`创建流程失败: ${created.json?.message}`);
  const workflowId = Number(created.json.data.workflowId);
  const saved = await putJson(`/api/v1/ai-workflows/workflows/${workflowKey}/draft`, {
    definition: def,
    remark: 'prompt smoke',
  });
  if (saved.json?.code !== 0) throw new Error(`保存草稿失败: ${saved.json?.message}`);
  const published = await postJson(`/api/v1/ai-workflows/workflows/${workflowKey}/publish`, {});
  if (published.json?.code !== 0) throw new Error(`发布失败: ${published.json?.message}`);
  return { workflowId, versionId: Number(published.json.data.publishedVersionId) };
}

async function stepFor(runId: number, nodeKey: string) {
  const [row] = await getDb()
    .select({
      status: aiWorkflowStepRuns.status,
      promptAssetKey: aiWorkflowStepRuns.promptAssetKey,
      promptAssetVersionId: aiWorkflowStepRuns.promptAssetVersionId,
      promptAssetVersionNo: aiWorkflowStepRuns.promptAssetVersionNo,
      inputJson: aiWorkflowStepRuns.inputJson,
      outputJson: aiWorkflowStepRuns.outputJson,
      errorMessage: aiWorkflowStepRuns.errorMessage,
    })
    .from(aiWorkflowStepRuns)
    .where(and(eq(aiWorkflowStepRuns.runId, runId), eq(aiWorkflowStepRuns.nodeKey, nodeKey)))
    .limit(1);
  return row;
}

/** M1 三条链路快照：enabled + current_version_id + 当前版本 definition hash */
async function m1Snapshot() {
  const rows = await getDb()
    .select({
      key: aiWorkflows.workflowKey,
      enabled: aiWorkflows.enabled,
      currentVersionId: aiWorkflows.currentVersionId,
      hash: aiWorkflowVersions.definitionHash,
    })
    .from(aiWorkflows)
    .leftJoin(aiWorkflowVersions, eq(aiWorkflowVersions.id, aiWorkflows.currentVersionId))
    .where(inArray(aiWorkflows.workflowKey, M1_CHAINS.map((item) => item.key)));
  return new Map(rows.map((row) => [String(row.key), row]));
}

async function promptAssetCounts() {
  const db = getDb();
  const [assets] = await db.select({ c: sql<number>`count(*)` }).from(aiPromptAssets);
  const [versions] = await db.select({ c: sql<number>`count(*)` }).from(aiPromptAssetVersions);
  return { assets: Number(assets?.c ?? 0), versions: Number(versions?.c ?? 0) };
}

async function main() {
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  const registryStatus = getToolRegistryStatus();
  const db = getDb();

  const grayBefore = await db
    .select({ key: sysConfigs.configKey, value: sysConfigs.configValue })
    .from(sysConfigs)
    .where(sql`${sysConfigs.configKey} in ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_stock_eval_v1_enabled')`);
  console.log(`基线灰度: ${grayBefore.map((r) => `${r.key}=${r.value}`).join(' | ')}`);

  const baselineAssets = await promptAssetCounts();
  console.log(`基线提示词资产计数 [assets,versions]=${baselineAssets.assets},${baselineAssets.versions}`);

  const m1Before = await m1Snapshot();
  console.log(`M1 基线: ${M1_CHAINS.map((item) => {
    const row = m1Before.get(item.key);
    return `${item.key}(v=${row?.currentVersionId},enabled=${row?.enabled},hash=${String(row?.hash).slice(0, 10)})`;
  }).join(' | ')}`);

  // 桩：捕获 llm 节点真正传给 provider 的输入（即渲染后的提示词）
  const originalRun = (aiModeService as any).run;
  const calls: Array<{ modeId: number; input: string; systemPrompt?: string }> = [];
  (aiModeService as any).run = async (modeId: number, dto: any) => {
    calls.push({ modeId, input: String(dto?.input ?? ''), systemPrompt: dto?.systemPrompt });
    return {
      run: { id: 910001, status: 'success', promptTokens: 10, completionTokens: 20, costYuan: '0.0001' },
      parseStatus: 'success',
      parseResult: { ok: true },
      responseLog: '{"ok":true}',
      errorMessage: null,
    };
  };

  const createdRunIds: number[] = [];
  const workflowIds: number[] = [];
  let assetId = 0;

  try {
    // ---------- 1. 建资产 v1 ----------
    section('1. 新建提示词资产（落 v1）');
    const createdAsset = await postJson('/api/v1/ai-prompts', {
      assetKey: ASSET_KEY,
      assetName: 'C-F prompt 实测资产',
      description: 'smoke',
      content: V1_CONTENT,
      variables: V1_VARIABLES,
    });
    check(createdAsset.json?.code === 0, `POST /ai-prompts 创建成功（code=${createdAsset.json?.code}）`, createdAsset.json);
    const detail = createdAsset.json?.data;
    assetId = Number(detail?.id);
    const v1Id = Number(detail?.currentVersionId);
    check(detail?.currentVersionNo === 1, `当前版本 v1（实际 v${detail?.currentVersionNo}）`);
    check(v1Id > 0, `currentVersionId 已落（${v1Id}）`);
    check(Array.isArray(detail?.versions) && detail.versions.length === 1, `版本清单 1 条（实际 ${detail?.versions?.length}）`);
    check(detail?.content === V1_CONTENT, '详情返回 v1 正文');

    const dup = await postJson('/api/v1/ai-prompts', {
      assetKey: ASSET_KEY,
      assetName: '重复 key',
      content: 'x',
    });
    check(dup.json?.code !== 0 && String(dup.json?.message).includes('已存在'), `重复 assetKey 被拒（code=${dup.json?.code}）`, dup.json);

    const undeclared = await postJson('/api/v1/ai-prompts', {
      assetKey: `${ASSET_KEY}_bad`,
      assetName: '未声明变量',
      content: '引用 {{notDeclared}}',
      variables: [],
    });
    check(undeclared.json?.code !== 0 && String(undeclared.json?.message).includes('未声明'), `正文变量未声明被拒（code=${undeclared.json?.code}）`, undeclared.json);

    // 配额口径：maxLlmCalls 与预检按「真实模型调用次数」算。本脚本的定义用 modeId=1（库里不存在），
    // 引擎静态兜底会按最大 9 次保守估计；而这里用桩替换了 aiModeService.run，真实就是 1 次，
    // 调用方显式声明，避免被保守上界误拦。
    const ONE_CALL = { expectedLlmCalls: 1 };

    // ---------- 2. 工作流引用 v1 跑通 ----------
    section('2. 工作流用 promptAssetKey 引用 → 跑通并记录版本');
    const wf = await createPublishedWorkflow(WORKFLOW_KEY, definition(ASSET_KEY));
    workflowIds.push(wf.workflowId);

    const run1Input = { stockCode: '600519', tag: 'alpha' };
    const run1 = await runWorkflow({ workflowKey: WORKFLOW_KEY, userId: USER_ID, input: run1Input, ...ONE_CALL });
    createdRunIds.push(run1.runId);
    check(run1.status === 'SUCCESS', `run1=SUCCESS（实际 ${run1.status}）`, run1.errorMessage);
    check(calls.length === 1, `run1 只调用 1 次 LLM（实际 ${calls.length}）`);
    check(
      calls[0]?.input === '只输出 JSON：{"echo":"600519","tag":"alpha","rev":1}',
      'run1 传给模型的输入是 v1 渲染结果（变量已替换）',
      calls[0]?.input,
    );

    const step1 = await stepFor(run1.runId, 'llm1');
    check(step1?.status === 'SUCCESS', `run1 llm1 trace=SUCCESS（${step1?.status}）`);
    check(step1?.promptAssetKey === ASSET_KEY, `trace 记录 assetKey（${step1?.promptAssetKey}）`);
    check(Number(step1?.promptAssetVersionId) === v1Id, `trace 记录 versionId=${v1Id}（实际 ${step1?.promptAssetVersionId}）`);
    check(Number(step1?.promptAssetVersionNo) === 1, `trace 记录 versionNo=1（实际 ${step1?.promptAssetVersionNo}）`);

    // ---------- 3. 新增 v2（不覆盖 v1） ----------
    section('3. 改内容生成 v2：旧版本保留、新版本生效');
    const createdV2 = await postJson(`/api/v1/ai-prompts/${ASSET_KEY}/versions`, {
      content: V2_CONTENT,
      variables: V1_VARIABLES,
      remark: 'v2 内容调整',
    });
    check(createdV2.json?.code === 0, `POST /versions 成功（code=${createdV2.json?.code}）`, createdV2.json);
    const v2Id = Number(createdV2.json?.data?.currentVersionId);
    check(createdV2.json?.data?.currentVersionNo === 2, `当前版本切到 v2（实际 v${createdV2.json?.data?.currentVersionNo}）`);
    check(v2Id !== v1Id, `v2 是新行（v1=${v1Id}, v2=${v2Id}）`);
    check(createdV2.json?.data?.versions?.length === 2, `版本清单 2 条（实际 ${createdV2.json?.data?.versions?.length}）`);

    const v1Detail = await getJson(`/api/v1/ai-prompts/${ASSET_KEY}?versionId=${v1Id}`);
    check(v1Detail.json?.data?.content === V1_CONTENT, '按 versionId 仍可读到 v1 原文（未被覆盖）');

    // ---------- 4. 再跑一次用 v2 ----------
    section('4. 再跑一次：使用 v2');
    calls.length = 0;
    const run2Input = { stockCode: '000001', tag: 'beta' };
    const run2 = await runWorkflow({ workflowKey: WORKFLOW_KEY, userId: USER_ID, input: run2Input, ...ONE_CALL });
    createdRunIds.push(run2.runId);
    check(run2.status === 'SUCCESS', `run2=SUCCESS（实际 ${run2.status}）`, run2.errorMessage);
    check(
      calls[0]?.input === '只输出 JSON：{"echo":"000001","tag":"beta","rev":2}',
      'run2 传给模型的输入是 v2 渲染结果',
      calls[0]?.input,
    );
    const step2 = await stepFor(run2.runId, 'llm1');
    check(Number(step2?.promptAssetVersionId) === v2Id, `run2 trace 指向 v2（实际 ${step2?.promptAssetVersionId}）`);
    check(Number(step2?.promptAssetVersionNo) === 2, `run2 trace versionNo=2（实际 ${step2?.promptAssetVersionNo}）`);

    // ---------- 5. 第一次 run 仍指向 v1 ----------
    section('5. 事后回查：第一次 run 仍指向 v1');
    const step1After = await stepFor(run1.runId, 'llm1');
    check(Number(step1After?.promptAssetVersionId) === v1Id, `run1 trace 仍是 v1（实际 ${step1After?.promptAssetVersionId}）`);
    check(Number(step1After?.promptAssetVersionNo) === 1, `run1 trace versionNo 仍为 1（实际 ${step1After?.promptAssetVersionNo}）`);
    check(step1After?.outputJson === step1?.outputJson, 'run1 trace 输出快照未被 v2 改写', step1After?.outputJson);

    // ---------- 6. 变量缺失 ----------
    section('6. 变量缺失：明确报错，不静默拼空串');
    calls.length = 0;
    const missingRun = await runWorkflow({ workflowKey: WORKFLOW_KEY, userId: USER_ID, input: { stockCode: '600519' }, ...ONE_CALL });
    createdRunIds.push(missingRun.runId);
    check(missingRun.status === 'FAILED', `变量缺失 run=FAILED（实际 ${missingRun.status}）`, missingRun);
    check(String(missingRun.errorMessage ?? '').includes('PROMPT_VAR_MISSING'), `错误含 PROMPT_VAR_MISSING（${missingRun.errorMessage}）`);
    check(String(missingRun.errorMessage ?? '').includes('tag'), `错误明确指出缺失变量 tag（${missingRun.errorMessage}）`);
    check(calls.length === 0, `变量缺失时没有调用模型（实际 ${calls.length} 次）`);
    console.log(`        报错样例: ${missingRun.errorMessage}`);

    // ---------- 7. 资产停用 ----------
    section('7. 资产停用：拒绝新执行，重新启用后恢复');
    const disabled = await postJson(`/api/v1/ai-prompts/${ASSET_KEY}/status`, { status: 'DISABLED' });
    check(disabled.json?.code === 0 && disabled.json?.data?.status === 'DISABLED', `资产已停用（code=${disabled.json?.code}）`);
    calls.length = 0;
    const disabledRun = await runWorkflow({ workflowKey: WORKFLOW_KEY, userId: USER_ID, input: run2Input, ...ONE_CALL });
    createdRunIds.push(disabledRun.runId);
    check(disabledRun.status === 'FAILED', `停用后 run=FAILED（实际 ${disabledRun.status}）`);
    check(String(disabledRun.errorMessage ?? '').includes('PROMPT_ASSET_DISABLED'), `错误含 PROMPT_ASSET_DISABLED（${disabledRun.errorMessage}）`);
    check(calls.length === 0, '停用时没有调用模型');

    const enabled = await postJson(`/api/v1/ai-prompts/${ASSET_KEY}/status`, { status: 'ACTIVE' });
    check(enabled.json?.code === 0 && enabled.json?.data?.status === 'ACTIVE', '资产重新启用成功');
    const rerun = await runWorkflow({ workflowKey: WORKFLOW_KEY, userId: USER_ID, input: run2Input, ...ONE_CALL });
    createdRunIds.push(rerun.runId);
    check(rerun.status === 'SUCCESS', `启用后同一入参可再次跑通（实际 ${rerun.status}）`);

    // ---------- 8. 定义期校验 ----------
    section('8. 定义期校验：promptAssetKey 与 input 不能同时配');
    const conflictKey = `${WORKFLOW_KEY}_conflict`;
    const createdConflict = await postJson('/api/v1/ai-workflows/workflows', {
      workflowKey: conflictKey,
      workflowName: 'C-F prompt 冲突校验',
      description: 'smoke',
    });
    workflowIds.push(Number(createdConflict.json?.data?.workflowId));
    const conflictSave = await putJson(`/api/v1/ai-workflows/workflows/${conflictKey}/draft`, {
      definition: definition(ASSET_KEY, '同时配 input'),
      remark: 'conflict',
    });
    check(conflictSave.json?.code !== 0, `同时配置被拒（code=${conflictSave.json?.code}）`, conflictSave.json);
    check(String(conflictSave.json?.message ?? '').includes('二选一'), `报错说明二选一`, conflictSave.json);
    check(
      String(conflictSave.json?.message ?? '').includes('INVALID_DEFINITION'),
      '报错语义 INVALID_DEFINITION',
      conflictSave.json,
    );

    // ---------- 9. 不引用资产的链路行为不变 ----------
    section('9. 不引用资产：llm 节点行为与之前一致');
    const legacyWf = await createPublishedWorkflow(LEGACY_WORKFLOW_KEY, definition(null, 'legacy-smoke-input'));
    workflowIds.push(legacyWf.workflowId);
    calls.length = 0;
    const legacyRun = await runWorkflow({
      workflowKey: LEGACY_WORKFLOW_KEY,
      userId: USER_ID,
      input: { stockCode: 'IGNORED' },
      ...ONE_CALL,
    });
    createdRunIds.push(legacyRun.runId);
    check(legacyRun.status === 'SUCCESS', `legacy run=SUCCESS（实际 ${legacyRun.status}）`, legacyRun.errorMessage);
    check(calls[0]?.input === 'legacy-smoke-input', `legacy 仍原样使用 config.input（${calls[0]?.input}）`);
    const legacyStep = await stepFor(legacyRun.runId, 'llm1');
    check(legacyStep?.promptAssetKey == null, `legacy trace 不写 assetKey（${legacyStep?.promptAssetKey}）`);
    check(legacyStep?.promptAssetVersionId == null && legacyStep?.promptAssetVersionNo == null, 'legacy trace 版本列为 NULL');

    // ---------- 10. M1 链路不变量 ----------
    section('10. M1 三条链路：hash / enabled / current_version_id 逐字段未变');
    const m1After = await m1Snapshot();
    for (const item of M1_CHAINS) {
      const before = m1Before.get(item.key);
      const after = m1After.get(item.key);
      check(Boolean(after), `${item.key} 仍存在`);
      check(Number(after?.currentVersionId) === item.versionId, `${item.key} current_version_id=${item.versionId}（实际 ${after?.currentVersionId}）`);
      check(Number(after?.enabled) === 0, `${item.key} enabled=0（实际 ${after?.enabled}）`);
      check(String(after?.hash) === String(before?.hash), `${item.key} definition hash 未变`);
    }

    // ---------- 11. 只读工具门禁 ----------
    section('11. 只读工具门禁不受影响');
    check(gate.ok, `启动门禁通过：登记 ${registryStatus.handlerKeys.length} 条，异常 ${gate.offending.length} 条`);
    const toolsCount = await db.select({ c: sql<number>`count(*)` }).from(sql`ai_tools`);
    check(Number(toolsCount[0]?.c ?? 0) === 12, `ai_tools 仍 12 条（实际 ${toolsCount[0]?.c}）`);
  } finally {
    // ---------- 清理 ----------
    section('12. 清理测试数据并恢复灰度');
    (aiModeService as any).run = originalRun;
    await updateWorkflowConfig('ai_workflow_enabled', 'false');
    await updateWorkflowConfig('ai_workflow_rollout_user_ids', '');
    await updateWorkflowConfig('ai_workflow_stock_eval_v1_enabled', 'false');

    if (createdRunIds.length) {
      await db.delete(aiWorkflowApprovals).where(inArray(aiWorkflowApprovals.runId, createdRunIds));
      await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, createdRunIds));
    }
    for (const workflowId of workflowIds) {
      if (!workflowId) continue;
      const versions = await db
        .select({ id: aiWorkflowVersions.id })
        .from(aiWorkflowVersions)
        .where(eq(aiWorkflowVersions.workflowId, workflowId));
      for (const version of versions) {
        await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, Number(version.id)));
      }
      await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, workflowId));
      await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.workflowId, workflowId));
      await db.delete(aiWorkflows).where(eq(aiWorkflows.id, workflowId));
    }
    if (assetId) {
      await db.delete(aiPromptAssetVersions).where(eq(aiPromptAssetVersions.promptAssetId, assetId));
      await db.delete(aiPromptAssets).where(eq(aiPromptAssets.id, assetId));
    }
    // 未声明变量的失败用例可能已落库（createAsset 校验在插入前，这里兜底清一次）
    const strayAssets = await db
      .select({ id: aiPromptAssets.id })
      .from(aiPromptAssets)
      .where(sql`${aiPromptAssets.assetKey} like ${`${ASSET_KEY}%`}`);
    for (const stray of strayAssets) {
      await db.delete(aiPromptAssetVersions).where(eq(aiPromptAssetVersions.promptAssetId, Number(stray.id)));
      await db.delete(aiPromptAssets).where(eq(aiPromptAssets.id, Number(stray.id)));
    }

    const grayAfter = await db
      .select({ key: sysConfigs.configKey, value: sysConfigs.configValue })
      .from(sysConfigs)
      .where(sql`${sysConfigs.configKey} in ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_stock_eval_v1_enabled')`);
    const grayMap = new Map(grayAfter.map((row) => [row.key, row.value]));
    check(grayMap.get('ai_workflow_enabled') === 'false', `ai_workflow_enabled=false（${grayMap.get('ai_workflow_enabled')}）`);
    check((grayMap.get('ai_workflow_rollout_user_ids') ?? '') === '', `rollout_user_ids 为空（${grayMap.get('ai_workflow_rollout_user_ids')}）`);
    check(grayMap.get('ai_workflow_stock_eval_v1_enabled') === 'false', `stock_eval_v1_enabled=false（${grayMap.get('ai_workflow_stock_eval_v1_enabled')}）`);

    const afterAssets = await promptAssetCounts();
    check(afterAssets.assets === baselineAssets.assets, `资产计数回到基线 ${baselineAssets.assets}（实际 ${afterAssets.assets}）`);
    check(afterAssets.versions === baselineAssets.versions, `版本计数回到基线 ${baselineAssets.versions}（实际 ${afterAssets.versions}）`);

    const leftoverRuns = await db
      .select({ c: sql<number>`count(*)` })
      .from(aiWorkflowRuns)
      .where(inArray(aiWorkflowRuns.workflowId, workflowIds.filter(Boolean)));
    check(Number(leftoverRuns[0]?.c ?? 0) === 0, `测试 run 已清理（剩余 ${leftoverRuns[0]?.c}）`);

    console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
    process.exit(failed > 0 ? 1 : 0);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
