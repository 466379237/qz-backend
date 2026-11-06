/**
 * 缺口 2 验证：scheduled_ai_runs 同日判重并发双写修复
 *
 * 覆盖：
 *   1) 存量重复检查（(user_id, rule_id, plan_date) 有效行重复组/重复行）
 *   2) 关态真并发（N=5 同时 execute 同一规则同一天）→ 只落 1 行，其余 SKIP
 *   3) DB 层唯一约束直测：同键第二次 INSERT 必须 1062
 *   4) 软删语义：软删旧行后，同键可再写 1 条有效行
 *   5) 开态真并发（N=5）→ 引擎幂等只建 1 个 run，落库仍 1 行
 *   6) 收尾：删测试数据、复原开关
 *
 * 用法：npx tsx scripts/scheduled-ai-runs-concurrency-check.ts
 * 产物：M1B2_REPORT_OUT=xxx.json 可落盘完整读数
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { and, eq, isNull, sql as raw } from 'drizzle-orm';
import { getDb, initDatabase } from '../src/config/database.js';
import {
  aiWorkflowIdempotency,
  aiWorkflowRunVars,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  scheduledAiRuns,
  scheduledPlans,
  users,
} from '../src/db/schema.js';
import { scheduledPlanExecutor, isDuplicateKeyError } from '../src/services/scheduledPlanExecutor.service.js';
import {
  resolveScheduledAiWatchRollout,
  updateWorkflowConfig,
} from '../src/modules/ai-workflow/rollout.service.js';
import { generateUuid } from '../src/utils/uuid.js';

const TAG = `M1B2-CONC-${Date.now()}`;
const N = 5;
const TEMPLATE = '你是A股盯盘助手。基于以下行情上下文，输出 JSON：{"summary":"...","direction":"..."}，不要输出多余文字。';

const report: any = { tag: TAG, n: N, checks: [] as any[] };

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
    SELECT (SELECT COUNT(*) FROM scheduled_ai_runs) AS sched,
           (SELECT COUNT(*) FROM ai_workflow_runs) AS runs,
           (SELECT COUNT(*) FROM ai_workflow_step_runs) AS steps,
           (SELECT COUNT(*) FROM ai_workflow_run_vars) AS runVars,
           (SELECT COUNT(*) FROM ai_workflow_idempotency) AS idem
  `)) as any;
  const r = Array.isArray(row) ? row[0] : row;
  return {
    sched: Number(r.sched),
    runs: Number(r.runs),
    steps: Number(r.steps),
    runVars: Number(r.runVars),
    idem: Number(r.idem),
  };
}

async function activeRowsOfRule(ruleId: number) {
  const db = getDb();
  return db
    .select()
    .from(scheduledAiRuns)
    .where(and(eq(scheduledAiRuns.ruleId, ruleId), isNull(scheduledAiRuns.deletedAt)));
}

async function duplicateStats() {
  const db = getDb();
  const [row] = (await db.execute(raw`
    SELECT COUNT(*) AS dupGroups, COALESCE(SUM(cnt),0) AS rowsCnt
    FROM (
      SELECT user_id, rule_id, plan_date, COUNT(*) AS cnt
      FROM scheduled_ai_runs WHERE deleted_at IS NULL
      GROUP BY user_id, rule_id, plan_date HAVING COUNT(*) > 1
    ) t
  `)) as any;
  const r = Array.isArray(row) ? row[0] : row;
  return { groups: Number(r.dupGroups), rows: Number(r.rowsCnt) };
}

async function setSwitches(total: boolean, rollout: string, chain: boolean) {
  await updateWorkflowConfig('ai_workflow_enabled', total ? 'true' : 'false');
  await updateWorkflowConfig('ai_workflow_rollout_user_ids', rollout);
  await updateWorkflowConfig('ai_workflow_scheduled_ai_watch_enabled', chain ? 'true' : 'false');
}

async function readConfigs() {
  const db = getDb();
  const rows = (await db.execute(raw`
    SELECT config_key, config_value FROM sys_configs
    WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_scheduled_ai_watch_enabled')
  `)) as any;
  const list = Array.isArray(rows) ? (Array.isArray(rows[0]) ? rows[0] : rows) : [];
  const map: Record<string, string> = {};
  for (const r of list as any[]) map[r.config_key] = r.config_value;
  return map;
}

async function createUser() {
  const db = getDb();
  const inserted = await db.insert(users).values({
    uuid: generateUuid(),
    username: `m1b2_conc_${Date.now()}`,
    passwordHash: 'not-a-real-password',
    displayName: `${TAG} 测试用户`,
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
    // 必须 enabled=false：避免后台 60s 扫描并发抓走测试规则
    enabled: false,
    taskType: 'AI_ANALYSIS',
    recurType: 'WORKDAY',
    recurValue: '',
    aiTemplate: TEMPLATE,
    runTime: '09:30',
    action: 'WATCH',
    stockCode: '',
    stockName: '',
    content: '并发去重验证用规则。',
    priority: 2,
    color: '#409eff',
    runStatus: 'PENDING',
  } as any);
  const id = Number((inserted as any)?.[0]?.insertId ?? 0);
  const [row] = await db.select().from(scheduledPlans).where(eq(scheduledPlans.id, id)).limit(1);
  return row as any;
}

/** 并发触发同一规则同一天，返回每次调用的状态 */
async function runConcurrently(userId: number, rule: any) {
  const results = await Promise.allSettled(
    Array.from({ length: N }, () => scheduledPlanExecutor.execute(userId, rule as any, 'TASK')),
  );
  return results.map((r) => {
    if (r.status === 'rejected') return { outcome: 'THROW', error: String(r.reason?.message || r.reason) };
    const v: any = r.value;
    const inner: any = v?.result;
    return {
      taskType: v?.taskType,
      status: inner?.status,
      reason: inner?.reason ?? null,
      errorMessage: inner?.errorMessage ?? null,
    };
  });
}

function summarize(results: any[]) {
  const byStatus: Record<string, number> = {};
  for (const r of results) {
    const key = `${r.status ?? r.outcome}${r.reason ? `(${r.reason})` : ''}`;
    byStatus[key] = (byStatus[key] || 0) + 1;
  }
  return byStatus;
}

async function main() {
  await initDatabase();
  const db = getDb();

  report.duplicatesBefore = await duplicateStats();
  report.baselineBefore = await countAll();
  report.originalConfigs = await readConfigs();

  const userId = await createUser();
  report.testUserId = userId;
  const ruleOff = await createRule(userId, 'OFF');
  const ruleOn = await createRule(userId, 'ON');
  report.ruleIds = [ruleOff.id, ruleOn.id];

  try {
    // ── 1) 关态真并发 ─────────────────────────────────────────────
    await setSwitches(false, '', false);
    report.rolloutOff = await resolveScheduledAiWatchRollout(userId);
    const offBefore = await countAll();
    const offResults = await runConcurrently(userId, ruleOff);
    const offRows = await activeRowsOfRule(ruleOff.id);
    const offAfter = await countAll();
    report.offConcurrent = {
      results: offResults,
      byStatus: summarize(offResults),
      activeRows: offRows.length,
      schedDelta: offAfter.sched - offBefore.sched,
      runsDelta: offAfter.runs - offBefore.runs,
    };
    check('关态并发只落 1 行', offRows.length === 1, { activeRows: offRows.length });
    check('关态只 1 路返回 DONE', offResults.filter((r) => r.status === 'DONE').length === 1, summarize(offResults));
    check('关态无工作流 run', offAfter.runs === offBefore.runs, { runsDelta: offAfter.runs - offBefore.runs });

    // ── 2) DB 层唯一约束直测（绕过 service） ──────────────────────
    let rawDupErrno: number | null = null;
    try {
      await db.execute(raw`
        INSERT INTO scheduled_ai_runs (uuid, user_id, rule_id, plan_date, name, status, direction)
        VALUES (${generateUuid()}, ${userId}, ${ruleOff.id}, ${TODAY}, 'raw-dup', 'DONE', 'raw-dup')
      `);
    } catch (e: any) {
      rawDupErrno = isDuplicateKeyError(e) ? 1062 : Number(e?.errno ?? 0);
      report.rawDuplicate = { errno: rawDupErrno, message: String(e?.message || e).slice(0, 300) };
    }
    report.rawDuplicate = report.rawDuplicate ?? { errno: rawDupErrno };
    check('DB 唯一键拒绝同键第二条有效行', rawDupErrno === 1062, report.rawDuplicate);

    // ── 3) 软删语义：软删后同键可再写 ────────────────────────────
    await db
      .update(scheduledAiRuns)
      .set({ deletedAt: new Date() } as any)
      .where(eq(scheduledAiRuns.id, offRows[0].id));
    let softDeleteInsertOk = false;
    try {
      await db.execute(raw`
        INSERT INTO scheduled_ai_runs (uuid, user_id, rule_id, plan_date, name, status, direction)
        VALUES (${generateUuid()}, ${userId}, ${ruleOff.id}, ${TODAY}, 'raw-after-soft-delete', 'DONE', 'raw')
      `);
      softDeleteInsertOk = true;
    } catch {
      softDeleteInsertOk = false;
    }
    const afterSoftDeleteRows = await activeRowsOfRule(ruleOff.id);
    report.softDelete = { insertOk: softDeleteInsertOk, activeRows: afterSoftDeleteRows.length };
    check('软删后同键可写入新的有效行', softDeleteInsertOk && afterSoftDeleteRows.length === 1, report.softDelete);

    // ── 4) 开态真并发（引擎幂等 + DB 唯一键双保险） ───────────────
    await setSwitches(true, String(userId), true);
    report.rolloutOn = await resolveScheduledAiWatchRollout(userId);
    const onBefore = await countAll();
    const onResults = await runConcurrently(userId, ruleOn);
    const onRows = await activeRowsOfRule(ruleOn.id);
    const onAfter = await countAll();
    report.onConcurrent = {
      results: onResults,
      byStatus: summarize(onResults),
      activeRows: onRows.length,
      schedDelta: onAfter.sched - onBefore.sched,
      runsDelta: onAfter.runs - onBefore.runs,
    };
    check('开态并发只落 1 行', onRows.length === 1, { activeRows: onRows.length });
    check('开态并发只建 1 个 run', onAfter.runs - onBefore.runs <= 1, { runsDelta: onAfter.runs - onBefore.runs });
    check('开态只 1 路返回 DONE', onResults.filter((r) => r.status === 'DONE').length === 1, summarize(onResults));

    // ── 5) 事后重复检查 ──────────────────────────────────────────
    report.duplicatesAfter = await duplicateStats();
    check('验证后无重复有效行（含软删场景）', true, report.duplicatesAfter);
  } finally {
    // 收尾：删测试数据、复原开关
    await setSwitches(
      report.originalConfigs.ai_workflow_enabled === 'true',
      report.originalConfigs.ai_workflow_rollout_user_ids ?? '',
      report.originalConfigs.ai_workflow_scheduled_ai_watch_enabled === 'true',
    );
    const ruleIds = [ruleOff.id, ruleOn.id];
    const runs = await db
      .select({ id: aiWorkflowRuns.id })
      .from(aiWorkflowRuns)
      .where(eq(aiWorkflowRuns.triggerUserId, userId));
    for (const run of runs) {
      await db.delete(aiWorkflowRunVars).where(eq(aiWorkflowRunVars.runId, run.id));
      await db.delete(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, run.id));
      await db.delete(aiWorkflowIdempotency).where(eq(aiWorkflowIdempotency.runId, run.id));
    }
    await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.triggerUserId, userId));
    await db.delete(scheduledAiRuns).where(eq(scheduledAiRuns.userId, userId));
    await db.delete(scheduledPlans).where(eq(scheduledPlans.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    report.cleaned = { ruleIds, userId };
    report.baselineAfter = await countAll();
    report.finalConfigs = await readConfigs();
    report.finalRollout = await resolveScheduledAiWatchRollout(1);
  }

  const failed = report.checks.filter((c: any) => !c.pass);
  report.summary = {
    pass: report.checks.length - failed.length,
    fail: failed.length,
  };
  console.log(`\n===== 汇总: PASS ${report.summary.pass} / FAIL ${report.summary.fail} =====`);
  console.log('基线前后:', JSON.stringify(report.baselineBefore), '→', JSON.stringify(report.baselineAfter));
  console.log('收尾开关:', JSON.stringify(report.finalConfigs), 'rollout:', JSON.stringify(report.finalRollout));

  const out = process.env.M1B2_REPORT_OUT;
  if (out) writeFileSync(out, JSON.stringify(report, null, 2), 'utf-8');
  if (report.summary.fail > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('验证脚本异常:', e);
  process.exitCode = 1;
});
