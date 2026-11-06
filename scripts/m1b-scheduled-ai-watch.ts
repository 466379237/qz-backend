/**
 * M1 第 2 条链路（定时 AI 盯盘）迁移验证
 *
 * 覆盖：
 *   1) 关态：总开关/白名单/子开关全关时，走 Job 的单规则执行单元，行为与改造前一致（1 次 LLM + 1 行落库、不产生工作流 run）；
 *   2) 开态：三键命中后走 scheduled_ai_watch_v1，给出 run 状态 / step 数 / LLM 调用次数与金额 / 落库行数；
 *   3) 幂等：service 层同日判重 + 引擎层同 idemKey replay（第 2 次不新建 run、不重复调用 LLM）；
 *   4) 失败注入：空白模板（每条规则各自失败，不拖垮同批其它规则）+ 模型不可达（工作流失败 → fail_fast 落 ERROR）；
 *   5) 影子：shadowMode 跑一次，校验 scheduled_ai_runs 零新增；
 *   6) 清理测试数据并复原全部配置，输出前后计数。
 */
import 'dotenv/config';
import { eq, inArray, sql as raw } from 'drizzle-orm';
import { getDb, initDatabase } from '../src/config/database.js';
import {
  aiModels,
  aiWorkflowIdempotency,
  aiWorkflowRunVars,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  scheduledAiRuns,
  scheduledPlans,
  users,
} from '../src/db/schema.js';
import { scheduledPlanExecutor } from '../src/services/scheduledPlanExecutor.service.js';
import { hotspotService } from '../src/services/hotspot.service.js';
import {
  SCHEDULED_AI_WATCH_WORKFLOW_KEY,
  resolveScheduledAiWatchRollout,
  updateWorkflowConfig,
} from '../src/modules/ai-workflow/rollout.service.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { generateUuid } from '../src/utils/uuid.js';

/**
 * 专用测试用户：白名单只放它，避免把真实用户 1 的定时规则在验证窗口内切到新路径
 * （真实规则若恰好到期，会被后台 scheduler 抓走并产生真实费用与落库）
 */
let USER_ID = 0;
const TAG = `M1B-WATCH-${Date.now()}`;
const report: any = { tag: TAG };

/** 与 legacy 同口径：本地日期 YYYY-MM-DD */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const TEMPLATE =
  '你是A股盯盘助手。根据用户给出的计划内容与市场数据，输出严格 JSON：' +
  '{"direction":"一句话分析方向","summary":"不超过80字的盯盘结论"}。只输出 JSON，不要多余文字。';

async function scalar(sqlText: any): Promise<any> {
  const rows = await getDb().execute(sqlText);
  const first = (Array.isArray(rows) ? rows[0] : rows) as any;
  return Array.isArray(first) ? first[0] : first;
}

async function countBaseline() {
  const row = await scalar(raw`
    SELECT (SELECT COUNT(*) FROM ai_workflows) wf,
           (SELECT COUNT(*) FROM ai_workflow_versions) ver,
           (SELECT COUNT(*) FROM ai_workflow_nodes) nodes,
           (SELECT COUNT(*) FROM ai_workflow_runs) runs,
           (SELECT COUNT(*) FROM ai_workflow_step_runs) steps,
           (SELECT COUNT(*) FROM ai_workflow_run_vars) runVars,
           (SELECT COUNT(*) FROM ai_workflow_idempotency) idem,
           (SELECT COUNT(*) FROM scheduled_ai_runs) aiRuns
  `);
  return {
    workflows: Number(row.wf),
    versions: Number(row.ver),
    nodes: Number(row.nodes),
    runs: Number(row.runs),
    steps: Number(row.steps),
    runVars: Number(row.runVars),
    idem: Number(row.idem),
    scheduledAiRuns: Number(row.aiRuns),
  };
}

async function setSwitches(total: boolean, rollout: string, chain: boolean) {
  await updateWorkflowConfig('ai_workflow_enabled', total ? 'true' : 'false');
  await updateWorkflowConfig('ai_workflow_rollout_user_ids', rollout);
  await updateWorkflowConfig('ai_workflow_scheduled_ai_watch_enabled', chain ? 'true' : 'false');
}

async function createRule(name: string, aiTemplate: string | null) {
  const db = getDb();
  const inserted = await db
    .insert(scheduledPlans)
    .values({
      uuid: generateUuid(),
      userId: USER_ID,
      name,
      // 必须 enabled=false：否则后台 scheduledPlanRunner（60s 扫描）会并发抓走测试规则，
      // 造成额外 run 与落库行，污染前后计数（execute 本身不校验 enabled，可直接调用）
      enabled: false,
      taskType: 'AI_ANALYSIS',
      recurType: 'WORKDAY',
      recurValue: '',
      aiTemplate,
      runTime: '09:30',
      action: 'WATCH',
      stockCode: '',
      stockName: '',
      content: '验证用盯盘规则：关注持仓波动与板块热度。',
      priority: 2,
      color: '#409eff',
      runStatus: 'PENDING',
    } as any);
  // MySQL 不支持 RETURNING，用 insertId 回查
  const id = Number((inserted as any)?.[0]?.insertId ?? 0);
  const [row] = await db.select().from(scheduledPlans).where(eq(scheduledPlans.id, id)).limit(1);
  return row as any;
}

async function rowsOfRule(ruleId: number) {
  const db = getDb();
  return db.select().from(scheduledAiRuns).where(eq(scheduledAiRuns.ruleId, ruleId));
}

async function runStats(runId: number) {
  const db = getDb();
  const [run] = await db.select().from(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, runId)).limit(1);
  const steps = await db.select().from(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, runId));
  return {
    runId,
    status: (run as any)?.status,
    errorMessage: (run as any)?.errorMessage ?? null,
    llmCalls: Number((run as any)?.llmCalls ?? 0),
    promptTokens: Number((run as any)?.promptTokens ?? 0),
    completionTokens: Number((run as any)?.completionTokens ?? 0),
    costYuan: String((run as any)?.costYuan ?? '0'),
    stepCount: steps.length,
    stepKeys: steps.map((s: any) => `${s.nodeKey}:${s.status}`),
  };
}

async function latestRunId(): Promise<number> {
  const row = await scalar(raw`SELECT COALESCE(MAX(id),0) AS maxId FROM ai_workflow_runs`);
  return Number(row.maxId);
}

async function main() {
  await initDatabase();
  const db = getDb();

  report.baselineBefore = await countBaseline();

  // 记录原始配置，收尾必须复原
  const configKeys = [
    'ai_workflow_enabled',
    'ai_workflow_rollout_user_ids',
    'ai_workflow_scheduled_ai_watch_enabled',
    'ai_workflow_fallback_policy',
  ];
  const originalConfigs: Record<string, string> = {};
  for (const key of configKeys) {
    const row = await scalar(raw`SELECT config_value FROM sys_configs WHERE config_key = ${key} LIMIT 1`);
    originalConfigs[key] = row ? String(row.config_value ?? '') : '';
  }
  report.originalConfigs = originalConfigs;

  const model = await hotspotService.resolveHotspotAiModel();
  report.model = { id: Number(model.id), modelName: (model as any).modelName, apiUrl: (model as any).apiUrl };

  const createdRuleIds: number[] = [];
  const createdRunIds: number[] = [];
  let testUserId = 0;

  // 专用测试用户（验证结束删除），白名单只放它
  {
    const inserted = await db.insert(users).values({
      uuid: generateUuid(),
      username: `m1b_watch_${Date.now()}`,
      passwordHash: 'not-a-real-password',
      displayName: `${TAG} 测试用户`,
      role: 'ADMIN',
    } as any);
    testUserId = Number((inserted as any)?.[0]?.insertId ?? 0);
    USER_ID = testUserId;
  }
  report.testUserId = testUserId;

  try {
    const ruleOff = await createRule(`${TAG}-OFF`, TEMPLATE);
    const ruleOn = await createRule(`${TAG}-ON`, TEMPLATE);
    const ruleEmpty = await createRule(`${TAG}-EMPTY`, null);
    const ruleAfterFail = await createRule(`${TAG}-AFTER-FAIL`, TEMPLATE);
    const ruleFail = await createRule(`${TAG}-LLM-FAIL`, TEMPLATE);
    createdRuleIds.push(ruleOff.id, ruleOn.id, ruleEmpty.id, ruleAfterFail.id, ruleFail.id);

    // ── 1) 关态：三键全关，Job 单规则执行单元 ──────────────────────────
    await setSwitches(false, '', false);
    report.rolloutOff = await resolveScheduledAiWatchRollout(USER_ID);
    const beforeOff = await countBaseline();
    const t0 = Date.now();
    const offResult = await scheduledPlanExecutor.execute(USER_ID, ruleOff, 'TASK');
    const offRows = await rowsOfRule(ruleOff.id);
    const afterOff = await countBaseline();
    report.off = {
      result: offResult,
      elapsedMs: Date.now() - t0,
      rows: offRows.length,
      row: offRows[0]
        ? {
            status: (offRows[0] as any).status,
            direction: (offRows[0] as any).direction,
            hasInput: !!((offRows[0] as any).input),
            hasResult: !!((offRows[0] as any).result),
            parseKeys: (offRows[0] as any).parseResult ? Object.keys((offRows[0] as any).parseResult) : [],
            errorMessage: (offRows[0] as any).errorMessage ?? null,
          }
        : null,
      workflowRunsDelta: afterOff.runs - beforeOff.runs,
      scheduledAiRunsDelta: afterOff.scheduledAiRuns - beforeOff.scheduledAiRuns,
    };

    // ── 2) 开态：三键命中，跑一次工作流 ────────────────────────────────
    await setSwitches(true, String(USER_ID), true);
    report.rolloutOn = await resolveScheduledAiWatchRollout(USER_ID);
    const beforeOn = await countBaseline();
    const maxRunBeforeOn = await latestRunId();
    const onResult = await scheduledPlanExecutor.execute(USER_ID, ruleOn, 'TASK');
    const onRows = await rowsOfRule(ruleOn.id);
    const afterOn = await countBaseline();
    const onRunIdRow = await scalar(raw`SELECT COALESCE(MAX(id),0) AS maxId FROM ai_workflow_runs`);
    const onRunId = Number(onRunIdRow.maxId);
    if (onRunId > maxRunBeforeOn) createdRunIds.push(onRunId);
    report.on = {
      result: onResult,
      rows: onRows.length,
      row: onRows[0]
        ? {
            status: (onRows[0] as any).status,
            direction: (onRows[0] as any).direction,
            hasInput: !!((onRows[0] as any).input),
            hasResult: !!((onRows[0] as any).result),
            parseKeys: (onRows[0] as any).parseResult ? Object.keys((onRows[0] as any).parseResult) : [],
          }
        : null,
      workflowRunsDelta: afterOn.runs - beforeOn.runs,
      scheduledAiRunsDelta: afterOn.scheduledAiRuns - beforeOn.scheduledAiRuns,
      run: onRunId > maxRunBeforeOn ? await runStats(onRunId) : null,
    };

    // ── 3) 幂等：service 层同日判重 ────────────────────────────────────
    const beforeRepeat = await countBaseline();
    const repeatResult = await scheduledPlanExecutor.execute(USER_ID, ruleOn, 'TASK');
    const repeatRows = await rowsOfRule(ruleOn.id);
    const afterRepeat = await countBaseline();
    report.serviceIdempotent = {
      secondCall: repeatResult,
      rowsAfterSecondCall: repeatRows.length,
      workflowRunsDelta: afterRepeat.runs - beforeRepeat.runs,
      scheduledAiRunsDelta: afterRepeat.scheduledAiRuns - beforeRepeat.scheduledAiRuns,
    };

    // ── 3b) 幂等：引擎层同 idemKey replay（绕过 service 判重） ─────────
    const idemKey = `m1b-parity:${TAG}`;
    const idemInput = {
      userInput: '【M1B 幂等验证】请输出盯盘方向 JSON。',
      template: TEMPLATE,
      modelId: Number(model.id),
      ruleName: `${TAG}-IDEM`,
      planDate: formatDate(new Date()),
    };
    const beforeIdem = await countBaseline();
    const idemFirst = await runWorkflow({
      workflowKey: SCHEDULED_AI_WATCH_WORKFLOW_KEY,
      userId: USER_ID,
      triggerType: 'SCHEDULED',
      input: idemInput,
      bizKey: idemKey,
      idemKey,
    });
    const idemSecond = await runWorkflow({
      workflowKey: SCHEDULED_AI_WATCH_WORKFLOW_KEY,
      userId: USER_ID,
      triggerType: 'SCHEDULED',
      input: idemInput,
      bizKey: idemKey,
      idemKey,
    });
    const afterIdem = await countBaseline();
    if (Number((idemFirst as any).runId) > 0) createdRunIds.push(Number((idemFirst as any).runId));
    if (idemSecond.idempotentReplay && Number((idemSecond as any).runId) > 0) {
      createdRunIds.push(Number((idemSecond as any).runId));
    }
    report.engineIdempotent = {
      firstStatus: idemFirst.status,
      firstRunId: (idemFirst as any).runId,
      secondStatus: idemSecond.status,
      secondRunId: (idemSecond as any).runId,
      secondIsReplay: !!idemSecond.idempotentReplay,
      runsDelta: afterIdem.runs - beforeIdem.runs,
      firstRunStats: await runStats(Number((idemFirst as any).runId)),
    };

    // ── 4a) 失败注入：空白模板（每条规则各自失败，不影响同批其它规则） ──
    const emptyResult = await scheduledPlanExecutor.execute(USER_ID, ruleEmpty, 'TASK');
    const emptyRows = await rowsOfRule(ruleEmpty.id);
    const afterFailResult = await scheduledPlanExecutor.execute(USER_ID, ruleAfterFail, 'TASK');
    const afterFailRows = await rowsOfRule(ruleAfterFail.id);
    report.failureInjectionEmptyTemplate = {
      emptyRuleResult: emptyResult,
      emptyRuleRows: emptyRows.length,
      emptyRuleRowStatus: emptyRows[0] ? (emptyRows[0] as any).status : null,
      nextRuleResult: afterFailResult,
      nextRuleRows: afterFailRows.length,
      nextRuleRowStatus: afterFailRows[0] ? (afterFailRows[0] as any).status : null,
      batchAborted: false,
    };
    // afterFail 若走了工作流，把它的 run 记入清理
    {
      const row = await scalar(raw`SELECT COALESCE(MAX(id),0) AS maxId FROM ai_workflow_runs`);
      const maxId = Number(row.maxId);
      if (maxId > 0 && !createdRunIds.includes(maxId)) createdRunIds.push(maxId);
    }

    // ── 4b) 失败注入：模型不可达（工作流失败 + fail_fast 落 ERROR） ────
    const originalApiUrl = String((model as any).apiUrl ?? '');
    await updateWorkflowConfig('ai_workflow_fallback_policy', 'fail_fast');
    try {
      await db.update(aiModels).set({ apiUrl: 'http://127.0.0.1:9/v1' } as any).where(eq(aiModels.id, Number(model.id)));
      const beforeFail = await countBaseline();
      const failResult = await scheduledPlanExecutor.execute(USER_ID, ruleFail, 'TASK');
      const failRows = await rowsOfRule(ruleFail.id);
      const afterFail = await countBaseline();
      const failRunRow = await scalar(raw`SELECT COALESCE(MAX(id),0) AS maxId FROM ai_workflow_runs`);
      const failRunId = Number(failRunRow.maxId);
      if (failRunId > 0 && !createdRunIds.includes(failRunId)) createdRunIds.push(failRunId);
      report.failureInjectionLlmUnreachable = {
        result: failResult,
        rows: failRows.length,
        rowStatus: failRows[0] ? (failRows[0] as any).status : null,
        errorMessage: failRows[0] ? (failRows[0] as any).errorMessage : null,
        workflowRunsDelta: afterFail.runs - beforeFail.runs,
        run: failRunId > 0 ? await runStats(failRunId) : null,
      };
    } finally {
      await db.update(aiModels).set({ apiUrl: originalApiUrl } as any).where(eq(aiModels.id, Number(model.id)));
      await updateWorkflowConfig('ai_workflow_fallback_policy', originalConfigs['ai_workflow_fallback_policy'] || 'legacy_on_error');
    }

    // ── 5) 影子：不写业务表 ────────────────────────────────────────────
    const beforeShadow = await countBaseline();
    const shadow = await runWorkflow({
      workflowKey: SCHEDULED_AI_WATCH_WORKFLOW_KEY,
      userId: USER_ID,
      triggerType: 'SCHEDULED',
      input: { ...idemInput, userInput: '【M1B 影子验证】请输出盯盘方向 JSON。' },
      bizKey: `m1b-shadow:${TAG}`,
      idemKey: `m1b-shadow:${TAG}`,
      shadowMode: true,
    });
    const afterShadow = await countBaseline();
    if (Number((shadow as any).runId) > 0 && !createdRunIds.includes(Number((shadow as any).runId))) {
      createdRunIds.push(Number((shadow as any).runId));
    }
    report.shadow = {
      status: shadow.status,
      outputKeys: shadow.output ? Object.keys(shadow.output as any) : [],
      scheduledAiRunsDelta: afterShadow.scheduledAiRuns - beforeShadow.scheduledAiRuns,
      runsDelta: afterShadow.runs - beforeShadow.runs,
      run: await runStats(Number((shadow as any).runId)),
    };
  } finally {
    // ── 6) 清理 + 复原 ───────────────────────────────────────────────
    try {
      await setSwitches(false, '', false);
      await updateWorkflowConfig('ai_workflow_fallback_policy', originalConfigs['ai_workflow_fallback_policy'] || 'legacy_on_error');
      await db.update(aiModels).set({ apiUrl: report.model.apiUrl } as any).where(eq(aiModels.id, report.model.id));

      if (createdRuleIds.length > 0) {
        await db.delete(scheduledAiRuns).where(inArray(scheduledAiRuns.ruleId, createdRuleIds));
        await db.delete(scheduledPlans).where(inArray(scheduledPlans.id, createdRuleIds));
      }
      if (createdRunIds.length > 0) {
        await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, createdRunIds));
        await db.delete(aiWorkflowRunVars).where(inArray(aiWorkflowRunVars.runId, createdRunIds));
        await db.delete(aiWorkflowIdempotency).where(inArray(aiWorkflowIdempotency.runId, createdRunIds));
        await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, createdRunIds));
      }
      if (testUserId) {
        await db.delete(users).where(eq(users.id, testUserId));
      }
      report.cleaned = { userId: testUserId, ruleIds: createdRuleIds, runIds: createdRunIds };
    } catch (e: any) {
      report.cleanupError = e?.message || String(e);
    }
    report.baselineAfter = await countBaseline();
    report.finalSwitches = {
      ai_workflow_enabled: (await scalar(raw`SELECT config_value FROM sys_configs WHERE config_key = 'ai_workflow_enabled'`)).config_value,
      ai_workflow_rollout_user_ids: (await scalar(raw`SELECT config_value FROM sys_configs WHERE config_key = 'ai_workflow_rollout_user_ids'`)).config_value,
      ai_workflow_scheduled_ai_watch_enabled: (await scalar(raw`SELECT config_value FROM sys_configs WHERE config_key = 'ai_workflow_scheduled_ai_watch_enabled'`)).config_value,
      ai_workflow_fallback_policy: (await scalar(raw`SELECT config_value FROM sys_configs WHERE config_key = 'ai_workflow_fallback_policy'`)).config_value,
    };
    report.finalRollout = await resolveScheduledAiWatchRollout(USER_ID);
  }

  const output = process.env.M1B_REPORT_OUT;
  if (output) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(output, JSON.stringify(report, null, 2), 'utf-8');
    console.log(`\n完整报告已写入 ${output}`);
  }
  console.log(JSON.stringify({
    off: report.off,
    on: report.on,
    serviceIdempotent: report.serviceIdempotent,
    engineIdempotent: report.engineIdempotent,
    failureInjectionEmptyTemplate: report.failureInjectionEmptyTemplate,
    failureInjectionLlmUnreachable: report.failureInjectionLlmUnreachable,
    shadow: report.shadow,
    baselineBefore: report.baselineBefore,
    baselineAfter: report.baselineAfter,
    finalSwitches: report.finalSwitches,
    finalRollout: report.finalRollout,
  }, null, 2));

  process.exit(0);
}

main().catch((e) => {
  console.error('M1 第 2 条验证失败:', e);
  process.exit(1);
});
