/**
 * M1 第 1 条链路（投资事件解读）新旧双跑对照 + 灰度四组合 + 影子零写入验证
 *
 * 做法：
 *   1) 临时把事件模式 temperature 置 0（两条路径共用同一模式，保证同模型同温度），跑完复原；
 *   2) 旧路径连跑 2 次（legacy1 / legacy2）——用「旧 vs 旧」的差异作为模型噪声基线；
 *   3) 打开子开关跑工作流 1 次（workflow），与 legacy1 逐字段比对；
 *   4) 断言：结构键/身份字段（代码、名称、主题名）的差异必须能在噪声基线里找到，
 *      否则视为实现分叉；
 *   5) 灰度四组合（总开关 × 子开关）逐一读 resolveInvestmentEventRollout；
 *   6) 直接以 shadowMode 跑一次工作流，校验业务表零写入；
 *   7) 清理测试数据并复原配置，给出前后计数。
 */
import 'dotenv/config';
import { eq, inArray, like, sql as raw } from 'drizzle-orm';
import { getDb, initDatabase } from '../src/config/database.js';
import {
  aiModeRuns,
  aiModes,
  aiWorkflowIdempotency,
  aiWorkflowRunVars,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  investmentEventStocks,
  investmentEvents,
} from '../src/db/schema.js';
import { investmentEventService } from '../src/services/investmentEvent.service.js';
import {
  resolveInvestmentEventRollout,
  updateWorkflowConfig,
  INVESTMENT_EVENT_WORKFLOW_KEY,
} from '../src/modules/ai-workflow/rollout.service.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { generateUuid } from '../src/utils/uuid.js';

const USER_ID = 1;
const BIZ_PREFIX = 'M1-EVENT-';
const report: any = {};

async function countBaseline() {
  const db = getDb();
  const [row] = await db.execute(raw`
    SELECT (SELECT COUNT(*) FROM ai_workflows) wf,
           (SELECT COUNT(*) FROM ai_workflow_versions) ver,
           (SELECT COUNT(*) FROM ai_workflow_nodes) nodes,
           (SELECT COUNT(*) FROM ai_workflow_runs) runs,
           (SELECT COUNT(*) FROM ai_workflow_step_runs) steps,
           (SELECT COUNT(*) FROM ai_workflow_run_vars) runVars,
           (SELECT COUNT(*) FROM ai_workflow_idempotency) idem
  `) as any;
  const r = Array.isArray(row) ? row[0] : row;
  return {
    workflows: Number(r.wf),
    versions: Number(r.ver),
    nodes: Number(r.nodes),
    runs: Number(r.runs),
    steps: Number(r.steps),
    runVars: Number(r.runVars),
    idem: Number(r.idem),
  };
}

async function setSwitch(total: boolean, rollout: string, chain: boolean) {
  await updateWorkflowConfig('ai_workflow_enabled', total ? 'true' : 'false');
  await updateWorkflowConfig('ai_workflow_rollout_user_ids', rollout);
  await updateWorkflowConfig('ai_workflow_investment_event_enabled', chain ? 'true' : 'false');
}

async function readEvent(id: number) {
  const db = getDb();
  const [row] = await db.select().from(investmentEvents).where(eq(investmentEvents.id, id)).limit(1);
  return row;
}

/** 深比较：返回 { path, kind, left, right } 列表 */
function diffObjects(left: any, right: any, prefix = ''): Array<{ path: string; kind: string; left: any; right: any }> {
  const out: Array<{ path: string; kind: string; left: any; right: any }> = [];
  const isObj = (v: any) => !!v && typeof v === 'object';
  if (Array.isArray(left) || Array.isArray(right)) {
    const a = Array.isArray(left) ? left : [];
    const b = Array.isArray(right) ? right : [];
    if (!Array.isArray(left)) out.push({ path: prefix, kind: 'type', left: typeof left, right: 'array' });
    if (!Array.isArray(right)) out.push({ path: prefix, kind: 'type', left: 'array', right: typeof right });
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
      if (i >= a.length) out.push({ path: `${prefix}[${i}]`, kind: 'missing-right', left: undefined, right: b[i] });
      else if (i >= b.length) out.push({ path: `${prefix}[${i}]`, kind: 'missing-left', left: a[i], right: undefined });
      else out.push(...diffObjects(a[i], b[i], `${prefix}[${i}]`));
    }
    return out;
  }
  if (isObj(left) && isObj(right)) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!(key in left)) out.push({ path, kind: 'missing-left', left: undefined, right: right[key] });
      else if (!(key in right)) out.push({ path, kind: 'missing-right', left: left[key], right: undefined });
      else out.push(...diffObjects(left[key], right[key], path));
    }
    return out;
  }
  if (left !== right) out.push({ path: prefix, kind: 'value', left, right });
  return out;
}

/** 差异分类：结构(键/类型) / 身份(代码名称主题) / 权威行情 / 叙述 */
function classify(path: string, kind: string): string {
  if (kind === 'missing-left' || kind === 'missing-right' || kind === 'type') return 'structure';
  if (/(^|\.)(code|name)$/.test(path) || /^themes\[\d+\]\.name$/.test(path) || /^affectedSectors\[\d+\]\.name$/.test(path)) {
    return 'identity';
  }
  if (/(^|\.)(price|changePct|dataDate)$/.test(path)) return 'authority';
  return 'narrative';
}

function summarizeDiffs(diffs: Array<{ path: string; kind: string; left: any; right: any }>) {
  const byKind: Record<string, string[]> = { structure: [], identity: [], authority: [], narrative: [] };
  for (const d of diffs) byKind[classify(d.path, d.kind)].push(d.path);
  return {
    total: diffs.length,
    structure: byKind.structure,
    identity: byKind.identity,
    authority: byKind.authority,
    narrative: byKind.narrative,
  };
}

/** 当前 ai_mode_runs 最大 id（用于按 run 归集成本） */
async function maxAiModeRunId(): Promise<number> {
  const db = getDb();
  const rows = await db.execute(raw`SELECT COALESCE(MAX(id),0) AS maxId FROM ai_mode_runs`);
  const first = (Array.isArray(rows) ? rows[0] : rows) as any;
  const row = Array.isArray(first) ? first[0] : first;
  return Number(row?.maxId ?? 0);
}

/** 统计 id > afterId 的 LLM 调用行数与成本（llmCallCount 口径，含重试产生的额外行） */
async function aiModeRunStatsAfter(afterId: number) {
  const db = getDb();
  const rows = await db.execute(raw`
    SELECT COUNT(*) AS cnt,
           COALESCE(SUM(prompt_tokens),0) AS pt,
           COALESCE(SUM(completion_tokens),0) AS ct,
           COALESCE(SUM(cost_yuan),0) AS cost,
           COALESCE(MAX(id),0) AS maxId
    FROM ai_mode_runs WHERE id > ${Number(afterId)}
  `);
  const first = (Array.isArray(rows) ? rows[0] : rows) as any;
  const row = Array.isArray(first) ? first[0] : first;
  return {
    llmCallCount: Number(row?.cnt ?? 0),
    promptTokens: Number(row?.pt ?? 0),
    completionTokens: Number(row?.ct ?? 0),
    costYuan: String(row?.cost ?? '0'),
    maxId: Number(row?.maxId ?? afterId),
  };
}

/** 按 a.b[0].c 路径取值，用于把噪声基线值并排展示 */
function pickPath(obj: any, path: string): any {
  const tokens = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur: any = obj;
  for (const t of tokens) {
    if (cur == null) return undefined;
    cur = cur[t];
  }
  return cur;
}

async function main() {
  await initDatabase();
  const db = getDb();
  report.baselineBefore = await countBaseline();

  // 事件模式温度临时置 0（新旧共用同一模式，才叫同模型同温度）
  const mode = await investmentEventService.resolveEventAiMode();
  const [modeRow] = await db.select({ temperature: aiModes.temperature }).from(aiModes).where(eq(aiModes.id, Number(mode.id))).limit(1);
  report.mode = { id: Number(mode.id), originalTemperature: modeRow?.temperature ?? null };
  await db.update(aiModes).set({ temperature: '0.0' }).where(eq(aiModes.id, Number(mode.id)));
  report.mode.appliedTemperature = '0.0';

  // 测试事件（直接落库，避免 create() 的 fire-and-forget 触发额外评估）
  const title = `${BIZ_PREFIX}储能容量电价新政`;
  const [ins] = await db
    .insert(investmentEvents)
    .values({
      uuid: generateUuid(),
      userId: USER_ID,
      title,
      content:
        '国家发改委发布通知，完善储能容量电价机制，明确 2027 年起对新型储能按可用容量给予容量电价补偿，'
        + '并要求各省制定配套细则。市场预期储能装机与 PCS 需求将加速。',
      occurredAt: new Date('2026-11-05T02:00:00Z'),
      followedAt: new Date(),
      level: 'HIGH',
      status: 'FOLLOWING',
      aiEvalStatus: 'PENDING',
    })
    .$returningId();
  const eventId = Number((ins as any).id);
  report.eventId = eventId;

  // ---------- 灰度四组合 ----------
  const combos: Array<{ total: boolean; rollout: string; chain: boolean }> = [
    { total: false, rollout: '*', chain: true },
    { total: true, rollout: '*', chain: false },
    { total: true, rollout: '', chain: true },
    { total: true, rollout: '*', chain: true },
  ];
  report.rolloutCombos = [];
  for (const combo of combos) {
    await setSwitch(combo.total, combo.rollout, combo.chain);
    const decision = await resolveInvestmentEventRollout(USER_ID);
    report.rolloutCombos.push({ ...combo, useWorkflow: decision.useWorkflow, reason: decision.reason });
  }

  // ---------- 旧路径 ×2 ----------
  await setSwitch(false, '*', false);
  const legacy1BaseId = await maxAiModeRunId();
  await investmentEventService.triggerAiEval(eventId, USER_ID, { awaitResult: true });
  const legacy1Row = await readEvent(eventId);
  const legacy1 = JSON.parse(String(legacy1Row?.aiRaw || '{}'));
  const legacy1Suggest = legacy1Row?.aiSuggest;
  const legacy1Cost = await aiModeRunStatsAfter(legacy1BaseId);

  await investmentEventService.triggerAiEval(eventId, USER_ID, { awaitResult: true });
  const legacy2Row = await readEvent(eventId);
  const legacy2 = JSON.parse(String(legacy2Row?.aiRaw || '{}'));
  const legacy2Suggest = legacy2Row?.aiSuggest;
  const legacy2Cost = await aiModeRunStatsAfter(legacy1Cost.maxId);

  // ---------- 工作流路径 ×1 ----------
  await setSwitch(true, '*', true);
  await investmentEventService.triggerAiEval(eventId, USER_ID, { awaitResult: true });
  const wfRow = await readEvent(eventId);
  const workflow = JSON.parse(String(wfRow?.aiRaw || '{}'));
  const workflowSuggest = wfRow?.aiSuggest;
  const workflowCost = await aiModeRunStatsAfter(legacy2Cost.maxId);

  const workflowRun = (
    await db
      .select()
      .from(aiWorkflowRuns)
      .where(eq(aiWorkflowRuns.bizKey, `investment_event:${eventId}`))
      .orderBy(aiWorkflowRuns.id)
  ).at(-1);

  // ---------- 逐字段对照 ----------
  const noise = diffObjects(legacy1, legacy2);
  const parity = diffObjects(legacy1, workflow);
  const noiseSummary = summarizeDiffs(noise);
  const paritySummary = summarizeDiffs(parity);
  report.compare = {
    legacy1Suggest,
    legacy2Suggest,
    workflowSuggest,
    suggestEqual: legacy1Suggest === workflowSuggest,
    legacy1VsLegacy2: noiseSummary,
    legacy1VsWorkflow: paritySummary,
    /** 结构/身份类差异若在「旧 vs 旧」噪声基线里找不到同路径差异，就是实现分叉 */
    forkCandidates: paritySummary.structure
      .concat(paritySummary.identity)
      .filter((p) => !noise.some((n) => n.path === p)),
  };
  report.compare.rawDiffs = parity.map((d) => ({
    path: d.path,
    kind: d.kind,
    category: classify(d.path, d.kind),
    inNoiseBaseline: noise.some((n) => n.path === d.path),
    legacy1: d.left,
    workflow: d.right,
    legacy2: pickPath(legacy2, d.path),
  }));

  // ---------- 成本（llmCallCount 口径 = 实际 ai_mode_runs 行数） ----------
  report.cost = {
    legacy1: legacy1Cost,
    legacy2: legacy2Cost,
    workflow: {
      ...workflowCost,
      workflowRunId: Number(workflowRun?.id ?? 0),
      workflowRunLlmCalls: Number(workflowRun?.llmCalls ?? 0),
      workflowRunPromptTokens: Number(workflowRun?.promptTokens ?? 0),
      workflowRunCompletionTokens: Number(workflowRun?.completionTokens ?? 0),
      workflowRunCostYuan: String(workflowRun?.costYuan ?? '0'),
    },
  };

  // ---------- 影子执行零写业务表 ----------
  const shadowEventBefore = await readEvent(eventId);
  const [stockCntBefore] = await db
    .select({ cnt: raw<number>`COUNT(*)` })
    .from(investmentEventStocks)
    .where(eq(investmentEventStocks.eventId, eventId));
  const prompt = (await import('../src/modules/data-analysis/providers/business/investmentEventNormalize.js'))
    .buildInvestmentEventPrompt(shadowEventBefore as any);
  const shadowOutcome = await runWorkflow({
    workflowKey: INVESTMENT_EVENT_WORKFLOW_KEY,
    userId: USER_ID,
    input: { prompt, aiModeId: Number(mode.id), aiModelId: Number((await investmentEventService.resolveEventAiModel()).id), eventId },
    bizKey: `investment_event:${eventId}`,
    triggerType: 'API',
    shadowMode: true,
  });
  const shadowEventAfter = await readEvent(eventId);
  const [stockCntAfter] = await db
    .select({ cnt: raw<number>`COUNT(*)` })
    .from(investmentEventStocks)
    .where(eq(investmentEventStocks.eventId, eventId));
  report.shadow = {
    status: shadowOutcome.status,
    outputParsedKeys: shadowOutcome.output?.parsed ? Object.keys(shadowOutcome.output.parsed) : [],
    writeGuardedNodes: shadowOutcome.shadowBlocked ?? 0,
    eventUnchanged:
      shadowEventBefore?.aiRaw === shadowEventAfter?.aiRaw
      && shadowEventBefore?.aiEvalStatus === shadowEventAfter?.aiEvalStatus
      && shadowEventBefore?.aiSuggest === shadowEventAfter?.aiSuggest,
    eventStocksBefore: Number(stockCntBefore?.cnt ?? 0),
    eventStocksAfter: Number(stockCntAfter?.cnt ?? 0),
  };

  // ---------- 清理 ----------
  const wfRunIds = (await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns).where(like(aiWorkflowRuns.bizKey, `investment_event:${eventId}`))).map((r) => Number(r.id));
  if (wfRunIds.length) {
    await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, wfRunIds));
    await db.delete(aiWorkflowRunVars).where(inArray(aiWorkflowRunVars.runId, wfRunIds));
    await db.delete(aiWorkflowIdempotency).where(inArray(aiWorkflowIdempotency.runId, wfRunIds));
    await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, wfRunIds));
  }
  await db.delete(investmentEventStocks).where(eq(investmentEventStocks.eventId, eventId));
  await db.delete(investmentEvents).where(eq(investmentEvents.id, eventId));

  // 配置复原为全关；模式温度复原
  await setSwitch(false, '', false);
  await db.update(aiModes).set({ temperature: report.mode.originalTemperature }).where(eq(aiModes.id, Number(mode.id)));

  report.cleanup = { removedWorkflowRunIds: wfRunIds, eventDeleted: true, switchesRestored: true };
  report.baselineAfter = await countBaseline();
  report.finalRollout = await resolveInvestmentEventRollout(USER_ID);

  console.log('\n===== M1 投资事件解读 迁移对照报告 =====');
  const outFile = process.env.M1_REPORT_OUT;
  if (outFile) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
    console.log(`完整报告已写入 ${outFile}`);
  }
  console.log(JSON.stringify({
    eventId: report.eventId,
    mode: report.mode,
    rolloutCombos: report.rolloutCombos,
    compare: {
      suggestEqual: report.compare.suggestEqual,
      legacy1VsLegacy2: report.compare.legacy1VsLegacy2,
      legacy1VsWorkflow: report.compare.legacy1VsWorkflow,
      forkCandidates: report.compare.forkCandidates,
    },
    cost: report.cost,
    shadow: report.shadow,
    baselineBefore: report.baselineBefore,
    baselineAfter: report.baselineAfter,
    finalRollout: report.finalRollout,
  }, null, 2));
  process.exit(0);
}

main().catch(async (err) => {
  console.error('M1 对照脚本失败：', err?.message || err);
  try {
    await setSwitch(false, '', false);
  } catch { /* ignore */ }
  process.exit(1);
});
