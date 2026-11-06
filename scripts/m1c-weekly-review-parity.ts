/**
 * M1 第 3 条验证：热点周度复盘迁移 hotspot_weekly_review_v1
 *
 * 覆盖：
 *   1) 关态真跑：1 次 LLM + 1 行 weekly_analysis_runs，输出结构与改造前同键
 *   2) 开态真跑：workflow run 状态 / step 数 / 真实 LLM 次数与金额 / tokens / 写入行数前后
 *   3) 幂等命中：同 idemKey 再触发不重复调 LLM、不新增 run
 *   4) 新旧对照：同路径自比得到噪声基线，再看 workflow vs legacy 的差异是否全部落在噪声内，
 *      输出 forkCandidates（不把「都在噪声内」说成「完全一致」）
 *   5) 影子执行：业务表（weekly_analysis_runs）零写入
 *   6) 收尾：删测试数据、开关复原为关
 *
 * 用法：npx tsx scripts/m1c-weekly-review-parity.ts
 * 产物：M1C_REPORT_OUT=xxx.json 可落盘完整读数
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { eq, inArray, sql as raw } from 'drizzle-orm';
import { getDb, initDatabase } from '../src/config/database.js';
import {
  aiModeRuns,
  aiWorkflowIdempotency,
  aiWorkflowRunVars,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  scheduledPlans,
  users,
  weeklyAnalysisRuns,
} from '../src/db/schema.js';
import { hotspotService } from '../src/services/hotspot.service.js';
import { hotspotFetchService } from '../src/modules/data-fetch/providers/hotspotFetch.provider.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import {
  HOTSPOT_WEEKLY_REVIEW_WORKFLOW_KEY,
  resolveWeeklyReviewRollout,
  updateWorkflowConfig,
} from '../src/modules/ai-workflow/rollout.service.js';
import { isTradingDay } from '../src/utils/tradingDays.js';
import { generateUuid } from '../src/utils/uuid.js';

const TAG = `M1C-WEEKLY-${Date.now()}`;
const report: any = { tag: TAG, checks: [] as any[] };

function check(name: string, pass: boolean, detail?: any) {
  report.checks.push({ name, pass, detail });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : ` | ${JSON.stringify(detail)}`}`);
}

function formatDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const TODAY = formatDate(new Date());

async function countAll() {
  const db = getDb();
  const [row] = (await db.execute(raw`
    SELECT (SELECT COUNT(*) FROM weekly_analysis_runs) AS weekly,
           (SELECT COUNT(*) FROM ai_mode_runs) AS modeRuns,
           (SELECT COUNT(*) FROM ai_workflow_runs) AS wfRuns,
           (SELECT COUNT(*) FROM ai_workflow_step_runs) AS steps,
           (SELECT COUNT(*) FROM ai_workflow_idempotency) AS idem
  `)) as any;
  const r = Array.isArray(row) ? row[0] : row;
  return {
    weekly: Number(r.weekly),
    modeRuns: Number(r.modeRuns),
    wfRuns: Number(r.wfRuns),
    steps: Number(r.steps),
    idem: Number(r.idem),
  };
}

async function maxModeRunId(): Promise<number> {
  const db = getDb();
  const [row] = (await db.execute(raw`SELECT COALESCE(MAX(id),0) AS maxId FROM ai_mode_runs`)) as any;
  const r = Array.isArray(row) ? row[0] : row;
  return Number(r.maxId);
}

async function readConfigs() {
  const db = getDb();
  const rows = (await db.execute(raw`
    SELECT config_key, config_value FROM sys_configs
    WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_weekly_review_enabled')
  `)) as any;
  const list = Array.isArray(rows) ? (Array.isArray(rows[0]) ? rows[0] : rows) : [];
  const map: Record<string, string> = {};
  for (const r of list as any[]) map[r.config_key] = r.config_value;
  return map;
}

async function setSwitches(total: boolean, rollout: string, weekly: boolean) {
  await updateWorkflowConfig('ai_workflow_enabled', total ? 'true' : 'false');
  await updateWorkflowConfig('ai_workflow_rollout_user_ids', rollout);
  await updateWorkflowConfig('ai_workflow_weekly_review_enabled', weekly ? 'true' : 'false');
}

async function createUser(suffix: string) {
  const db = getDb();
  const inserted = await db.insert(users).values({
    uuid: generateUuid(),
    username: `m1c_${suffix}_${Date.now()}`,
    passwordHash: 'not-a-real-password',
    displayName: `${TAG} ${suffix}`,
    role: 'ADMIN',
  } as any);
  return Number((inserted as any)?.[0]?.insertId ?? 0);
}

async function createRule(userId: number, suffix: string) {
  const db = getDb();
  const inserted = await db.insert(scheduledPlans).values({
    uuid: generateUuid(),
    userId,
    name: `${TAG}-${suffix}`,
    enabled: false, // 必须关：避免后台 60s 扫描并发抓走测试规则
    taskType: 'WEEKLY_ANALYSIS',
    recurType: 'WORKDAY',
    recurValue: '',
    aiTemplate: '',
    runTime: '10:00',
    action: 'WATCH',
    stockCode: '',
    stockName: '',
    content: 'M1C 周度复盘迁移验证用规则。',
    priority: 2,
    color: '#409eff',
    runStatus: 'PENDING',
  } as any);
  return Number((inserted as any)?.[0]?.insertId ?? 0);
}

/** 把嵌套对象拍平成 path→value，便于按路径做差异对比 */
function flatten(value: any, prefix = '', out: Record<string, any> = {}): Record<string, any> {
  if (value === null || value === undefined) {
    out[prefix || '$'] = value;
    return out;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) out[prefix || '$'] = '[]';
    else value.forEach((item, i) => flatten(item, `${prefix}[${i}]`, out));
    return out;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) out[prefix || '$'] = '{}';
    else for (const k of keys) flatten(value[k], prefix ? `${prefix}.${k}` : k, out);
    return out;
  }
  out[prefix || '$'] = value;
  return out;
}

function diffPaths(a: Record<string, any>, b: Record<string, any>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out: string[] = [];
  for (const k of keys) {
    if (!(k in a) || !(k in b)) out.push(k);
    else if (String(a[k]) !== String(b[k])) out.push(k);
  }
  return out.sort();
}

/** 结构签名：数组折叠为 []，只回答「有哪些键」，不受 LLM 输出条数影响 */
function shapeOf(value: any, prefix = '', out: string[] = []): string[] {
  if (value === null || value === undefined) {
    out.push(prefix || '$');
    return out;
  }
  if (Array.isArray(value)) {
    out.push(`${prefix || '$'}[]`);
    if (value.length > 0) shapeOf(value[0], `${prefix}[]`, out);
    return out;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) out.push(prefix || '$');
    else for (const k of keys) shapeOf(value[k], prefix ? `${prefix}.${k}` : k, out);
    return out;
  }
  out.push(prefix || '$');
  return out;
}

/**
 * 把输出拆成两半：
 *   - harness：代码路径产出的结构（run 行、requestLog、parseStatus、usedAiMode 等）
 *   - parseResult：LLM 生成的内容，本身每次都不一样，不能作为「一致性」判据
 */
function splitOutput(out: any): { harness: any; parseResult: any } {
  const result = out?.result ?? {};
  const { parseResult, ...restResult } = result;
  return { harness: { ...(out ?? {}), result: restResult }, parseResult };
}

async function readWorkflowRun(userId: number) {
  const db = getDb();
  const rows = (await db.execute(raw`
    SELECT id, run_no, status, llm_calls, prompt_tokens, completion_tokens, cost_yuan, shadow_mode
    FROM ai_workflow_runs WHERE trigger_user_id = ${userId} ORDER BY id DESC LIMIT 1
  `)) as any;
  const list = Array.isArray(rows) ? (Array.isArray(rows[0]) ? rows[0] : rows) : [];
  return (list as any[])[0] ?? null;
}

async function readLatestModeRun(afterId: number) {
  const db = getDb();
  const rows = (await db.execute(raw`
    SELECT id, mode_id, status, prompt_tokens, completion_tokens, cost_yuan
    FROM ai_mode_runs WHERE id > ${afterId} ORDER BY id DESC LIMIT 1
  `)) as any;
  const list = Array.isArray(rows) ? (Array.isArray(rows[0]) ? rows[0] : rows) : [];
  return (list as any[])[0] ?? null;
}

async function readSteps(runId: number) {
  const db = getDb();
  const rows = (await db.execute(raw`
    SELECT node_key, node_type, status, seq FROM ai_workflow_step_runs
    WHERE run_id = ${runId} ORDER BY seq
  `)) as any;
  const list = Array.isArray(rows) ? (Array.isArray(rows[0]) ? rows[0] : rows) : [];
  return list as any[];
}

async function main() {
  await initDatabase();
  const db = getDb();

  if (!isTradingDay(TODAY)) {
    throw new Error(`今天 ${TODAY} 非交易日，周报链路会被交易日门禁跳过，无法验证`);
  }

  report.baselineBefore = await countAll();
  report.originalConfigs = await readConfigs();
  const modeMaxId = await maxModeRunId();
  report.modeRunMaxIdBefore = modeMaxId;

  const noiseUser = await createUser('noise');
  const offUser = await createUser('off');
  const onUser = await createUser('on');
  const offRuleId = await createRule(offUser, 'OFF');
  const onRuleId = await createRule(onUser, 'ON');
  report.users = { noiseUser, offUser, onUser };
  report.rules = { offRuleId, onRuleId };

  try {
    await setSwitches(false, '', false);
    report.rolloutOff = await resolveWeeklyReviewRollout(onUser);

    // ── 1) 噪声基线：同一 legacy 路径连跑两次，差异即「LLM 非确定性」 ─────────
    const noise1 = await hotspotService.queryWeeklyAnalysis(noiseUser, {});
    const noise2 = await hotspotService.queryWeeklyAnalysis(noiseUser, {});
    const noiseSplit1 = splitOutput(noise1);
    const noiseSplit2 = splitOutput(noise2);
    const noiseHarnessPaths = diffPaths(flatten(noiseSplit1.harness), flatten(noiseSplit2.harness));
    const noiseContentPaths = diffPaths(flatten(noiseSplit1.parseResult), flatten(noiseSplit2.parseResult));
    report.noise = {
      calls: 2,
      harnessDiffPathCount: noiseHarnessPaths.length,
      harnessDiffPaths: noiseHarnessPaths.slice(0, 40),
      contentDiffPathCount: noiseContentPaths.length,
    };

    // ── 2) 关态真跑：与改造前同路径（legacy aiModeService.run + saveWeeklyAnalysisRun） ──
    const offBefore = await countAll();
    const offOut = await hotspotService.queryWeeklyAnalysis(offUser, {});
    await hotspotService.saveWeeklyAnalysisRun(offUser, offOut, { source: 'MANUAL' });
    const offAfter = await countAll();
    report.off = {
      topKeys: Object.keys(offOut as any).sort(),
      resultKeys: Object.keys((offOut as any).result ?? {}).sort(),
      shape: shapeOf(offOut).sort(),
      weeklyDelta: offAfter.weekly - offBefore.weekly,
      modeRunsDelta: offAfter.modeRuns - offBefore.modeRuns,
      wfRunsDelta: offAfter.wfRuns - offBefore.wfRuns,
      modeRun: await readLatestModeRun(modeMaxId),
      status: (offOut as any).result?.parseResult ? 'DONE' : 'ERROR',
    };
    check('关态：只落 1 行周报', report.off.weeklyDelta === 1, { weeklyDelta: report.off.weeklyDelta });
    check('关态：只 1 次 LLM 且不建 workflow run',
      report.off.modeRunsDelta === 1 && report.off.wfRunsDelta === 0,
      { modeRunsDelta: report.off.modeRunsDelta, wfRunsDelta: report.off.wfRunsDelta });
    check('关态：LLM 记录 mode_id=11（周分析）', Number(report.off.modeRun?.mode_id) === 11,
      { modeId: report.off.modeRun?.mode_id, status: report.off.modeRun?.status });

    // ── 3) 开态真跑 ────────────────────────────────────────────────────────
    await setSwitches(true, String(onUser), true);
    report.rolloutOn = await resolveWeeklyReviewRollout(onUser);
    const onBefore = await countAll();
    const idemKey = `weekly_review:${onUser}:${TODAY}`;
    const onOut = await hotspotService.queryWeeklyAnalysis(onUser, {}, { idemKey, triggerType: 'SCHEDULED' });
    await hotspotService.saveWeeklyAnalysisRun(onUser, onOut, {
      source: 'SCHEDULE',
      ruleId: onRuleId,
      runTime: '10:00',
    });
    const onAfter = await countAll();
    const wfRun = await readWorkflowRun(onUser);
    const steps = wfRun ? await readSteps(Number(wfRun.id)) : [];
    report.on = {
      workflowKey: HOTSPOT_WEEKLY_REVIEW_WORKFLOW_KEY,
      run: wfRun,
      steps,
      stepCount: steps.length,
      weeklyDelta: onAfter.weekly - onBefore.weekly,
      modeRunsDelta: onAfter.modeRuns - onBefore.modeRuns,
      wfRunsDelta: onAfter.wfRuns - onBefore.wfRuns,
      idemDelta: onAfter.idem - onBefore.idem,
      modeRun: await readLatestModeRun(modeMaxId),
      parseStatus: (onOut as any).result?.parseStatus,
    };
    check('开态：workflow run 为 SUCCESS', String(wfRun?.status) === 'SUCCESS', { status: wfRun?.status, runNo: wfRun?.run_no });
    check('开态：5 个节点全部执行', steps.length === 5 && steps.every((s: any) => s.status === 'SUCCESS'),
      { stepCount: steps.length, nodes: steps.map((s: any) => `${s.node_key}:${s.status}`) });
    check('开态：引擎记账 1 次 LLM', Number(wfRun?.llm_calls) === 1, { llmCalls: wfRun?.llm_calls });
    check('开态：只落 1 行周报', report.on.weeklyDelta === 1, { weeklyDelta: report.on.weeklyDelta });
    check('开态：只建 1 个 workflow run', report.on.wfRunsDelta === 1, { wfRunsDelta: report.on.wfRunsDelta });

    // ── 4) 幂等命中：同 idemKey 再触发 ───────────────────────────────────────
    const replayBefore = await countAll();
    let replayErrorName: string | null = null;
    try {
      await hotspotService.queryWeeklyAnalysis(onUser, {}, { idemKey, triggerType: 'SCHEDULED' });
    } catch (e: any) {
      replayErrorName = e?.name || null;
    }
    const replayAfter = await countAll();
    report.replay = {
      errorName: replayErrorName,
      modeRunsDelta: replayAfter.modeRuns - replayBefore.modeRuns,
      wfRunsDelta: replayAfter.wfRuns - replayBefore.wfRuns,
    };
    check('幂等命中：不重复调 LLM、不新增 run',
      replayErrorName === 'WeeklyReviewReplayError'
        && report.replay.modeRunsDelta === 0
        && report.replay.wfRunsDelta === 0,
      report.replay);

    // ── 5) 新旧对照 ─────────────────────────────────────────────────────────
    const legacySplit = splitOutput(offOut);
    const wfSplit = splitOutput(onOut);

    // 结构层：只比「有哪些键/嵌套形状」，数组条数折叠
    const harnessShapeEqual =
      JSON.stringify(shapeOf(legacySplit.harness).sort()) === JSON.stringify(shapeOf(wfSplit.harness).sort());
    const parseShapeEqual =
      JSON.stringify(shapeOf(legacySplit.parseResult).sort()) === JSON.stringify(shapeOf(wfSplit.parseResult).sort());

    // 值层：harness 中代码产出的字段，差异必须落在噪声基线内
    const harnessDiff = diffPaths(flatten(wfSplit.harness), flatten(legacySplit.harness));
    const harnessForks = harnessDiff.filter((p) => !noiseHarnessPaths.includes(p));

    // 内容层：parseResult 是 LLM 生成内容，逐字段必然不同；只做读数，不作「一致」判据
    const contentDiff = diffPaths(flatten(wfSplit.parseResult), flatten(legacySplit.parseResult));

    report.parity = {
      topLevelKeysEqual: JSON.stringify(Object.keys(offOut as any).sort()) === JSON.stringify(Object.keys(onOut as any).sort()),
      resultKeysEqual:
        JSON.stringify(Object.keys((offOut as any).result ?? {}).sort()) ===
        JSON.stringify(Object.keys((onOut as any).result ?? {}).sort()),
      harnessShapeEqual,
      parseResultShapeEqual: parseShapeEqual,
      harnessDiffPathCount: harnessDiff.length,
      harnessNoisePathCount: noiseHarnessPaths.length,
      harnessValueForks: harnessForks,
      harnessForkCount: harnessForks.length,
      contentDiffPathCount: contentDiff.length,
      contentNoiseDiffPathCount: noiseContentPaths.length,
      note: 'parseResult 为 LLM 生成内容，两次同路径调用也不同；不作为一致性判据，只报读数',
    };
    check('新旧对照：顶层键一致', report.parity.topLevelKeysEqual, { keys: report.parity.topLevelKeysEqual ? 'same' : 'diff' });
    check('新旧对照：result 键一致', report.parity.resultKeysEqual, { keys: report.parity.resultKeysEqual ? 'same' : 'diff' });
    check('新旧对照：harness 结构形状一致', harnessShapeEqual, { shape: harnessShapeEqual ? 'same' : 'diff' });
    check('新旧对照：harness 值差异全部落在噪声内（forkCandidates=0）',
      harnessForks.length === 0,
      { harnessDiffPathCount: harnessDiff.length, noisePathCount: noiseHarnessPaths.length, harnessForks });
    // 明确只报读数：不把「都落在噪声内」包装成「完全一致」
    check('新旧对照：parseResult 内容差异读数（非一致性判据）', true, {
      contentDiffPathCount: contentDiff.length,
      noiseContentDiffPathCount: noiseContentPaths.length,
      parseResultShapeEqual: parseShapeEqual,
    });

    // ── 6) 影子执行：业务表零写入 ───────────────────────────────────────────
    const mode = await hotspotService.resolveWeeklyAnalysisAiMode({ requireEnabled: true });
    const model = await hotspotService.resolveWeeklyAnalysisAiModel();
    const refresh = await hotspotFetchService.refreshForAiQuery('week');
    const shadowInput = hotspotService.buildWeeklyAnalysisUserInput({}, {
      dataSource: refresh.dataSource,
      liveError: refresh.liveError,
    });
    const shadowBefore = await countAll();
    const shadowOutcome = await runWorkflow({
      workflowKey: HOTSPOT_WEEKLY_REVIEW_WORKFLOW_KEY,
      userId: noiseUser,
      triggerType: 'MANUAL',
      input: { modeId: mode.id, modelId: model.id, input: shadowInput },
      shadowMode: true,
    });
    const shadowAfter = await countAll();
    const shadowSteps = shadowOutcome.runId ? await readSteps(Number(shadowOutcome.runId)) : [];
    report.shadow = {
      status: shadowOutcome.status,
      runId: shadowOutcome.runId,
      stepCount: shadowSteps.length,
      weeklyDelta: shadowAfter.weekly - shadowBefore.weekly,
      wfRunsDelta: shadowAfter.wfRuns - shadowBefore.wfRuns,
      modeRunsDelta: shadowAfter.modeRuns - shadowBefore.modeRuns,
    };
    check('影子执行：SUCCESS 且业务表零写入',
      shadowOutcome.status === 'SUCCESS' && report.shadow.weeklyDelta === 0,
      { status: shadowOutcome.status, weeklyDelta: report.shadow.weeklyDelta, steps: shadowSteps.length });
    check('影子执行：同样跑满 5 节点', shadowSteps.length === 5, { stepCount: shadowSteps.length });
  } finally {
    // 收尾：开关复原为关 + 清理测试数据
    await setSwitches(
      report.originalConfigs.ai_workflow_enabled === 'true',
      report.originalConfigs.ai_workflow_rollout_user_ids ?? '',
      report.originalConfigs.ai_workflow_weekly_review_enabled === 'true',
    );

    const userIds = [noiseUser, offUser, onUser];
    const runs = await db
      .select({ id: aiWorkflowRuns.id })
      .from(aiWorkflowRuns)
      .where(inArray(aiWorkflowRuns.triggerUserId, userIds));
    for (const run of runs) {
      await db.delete(aiWorkflowRunVars).where(eq(aiWorkflowRunVars.runId, run.id));
      await db.delete(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, run.id));
      await db.delete(aiWorkflowIdempotency).where(eq(aiWorkflowIdempotency.runId, run.id));
    }
    await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.triggerUserId, userIds));
    await db.delete(weeklyAnalysisRuns).where(inArray(weeklyAnalysisRuns.userId, userIds));
    // 只删本次新增的 ai_mode_runs，避免误伤历史
    await db.execute(raw`DELETE FROM ai_mode_runs WHERE id > ${modeMaxId}`);
    await db.delete(scheduledPlans).where(inArray(scheduledPlans.userId, userIds));
    await db.delete(users).where(inArray(users.id, userIds));

    report.cleaned = { userIds, deletedWorkflowRuns: runs.length };
    report.baselineAfter = await countAll();
    report.finalConfigs = await readConfigs();
    report.finalRollout = await resolveWeeklyReviewRollout(onUser);
  }

  const failed = report.checks.filter((c: any) => !c.pass);
  report.summary = { pass: report.checks.length - failed.length, fail: failed.length };
  console.log(`\n===== 汇总: PASS ${report.summary.pass} / FAIL ${report.summary.fail} =====`);
  console.log('基线前后:', JSON.stringify(report.baselineBefore), '→', JSON.stringify(report.baselineAfter));
  console.log('收尾开关:', JSON.stringify(report.finalConfigs), 'rollout:', JSON.stringify(report.finalRollout));

  const out = process.env.M1C_REPORT_OUT;
  if (out) writeFileSync(out, JSON.stringify(report, null, 2), 'utf-8');
  if (report.summary.fail > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error('验证脚本异常:', e);
    process.exitCode = 1;
  })
  .finally(() => {
    // 关闭连接池，避免脚本跑完挂住
    setTimeout(() => process.exit(process.exitCode ?? 0), 200);
  });
