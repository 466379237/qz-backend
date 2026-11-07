/**
 * M3 第一条：复盘总览（review_overview_v1）验收（不提交）
 * 1) 关态（灰度关）跑一次：返回结构键、LLM 调用次数、写库行数
 * 2) 开态（三层灰度开）真跑一次：run 状态/步数/迭代数/真实调用与金额/写库行数
 * 3) 预检：临时把定义 maxLlmCalls 降到 0 → 0 调用 + 不回落
 * 4) 新旧对照：legacy 自比作噪声基线，workflow vs legacy 差异是否全落基线内 → forkCandidates
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';
import { aiModelService } from '../src/modules/data-analysis/providers/aiModel.provider.js';

const TAG = `m3ov_${Date.now()}`;
let conn: mysql.Connection;

async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const [rows] = await conn.query(sql, params);
  return rows as T[];
}
async function exec(sql: string, params: any[] = []): Promise<mysql.ResultSetHeader> {
  const [res] = await conn.query(sql, params);
  return res as mysql.ResultSetHeader;
}
async function count(sql: string, params: any[] = []): Promise<number> {
  const [row] = await q<any>(sql, params);
  return Number(row.n);
}
async function getConfig(key: string): Promise<string | null> {
  const rows = await q<any>(`SELECT config_value FROM sys_configs WHERE config_key = ? AND deleted_at IS NULL LIMIT 1`, [key]);
  return rows[0]?.config_value ?? null;
}
async function setConfig(key: string, value: string) {
  await exec(
    `INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, enabled, created_at, updated_at)
     VALUES (UUID(), ?, ?, ?, 'ai_workflow', 1, NOW(), NOW())
     ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), deleted_at = NULL, enabled = 1`,
    [key, value, key],
  );
}
const toDefText = (v: any) => (typeof v === 'string' ? v : JSON.stringify(v));

/** 结构键（顶层 + summary 内层），用于新旧对照 */
function shapeKeys(value: any): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const keys = Object.keys(value).sort();
  const summary = value.summary;
  if (summary && typeof summary === 'object' && !Array.isArray(summary)) {
    keys.push(...Object.keys(summary).sort().map((k) => `summary.${k}`));
  }
  return keys;
}
function diffKeys(a: string[], b: string[]): string[] {
  const setA = new Set(a);
  const setB = new Set(b);
  const out: string[] = [];
  for (const k of setA) if (!setB.has(k)) out.push(`-${k}`);
  for (const k of setB) if (!setA.has(k)) out.push(`+${k}`);
  return out.sort();
}

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);

  const counts = async () => ({
    users: await count('SELECT COUNT(*) n FROM users'),
    reviews: await count('SELECT COUNT(*) n FROM review_records'),
    workflowRuns: await count('SELECT COUNT(*) n FROM ai_workflow_runs'),
    stepRuns: await count('SELECT COUNT(*) n FROM ai_workflow_step_runs'),
    runVars: await count('SELECT COUNT(*) n FROM ai_workflow_run_vars'),
    modeRuns: await count('SELECT COUNT(*) n FROM ai_mode_runs'),
  });
  const baseline = await counts();
  const maxModeRunIdBefore = await count('SELECT COALESCE(MAX(id),0) n FROM ai_mode_runs');
  console.log('[基线-前]', JSON.stringify(baseline));

  // 临时用户 + 复盘记录（总览 step 本身不写 review_records，这里只为 bizKey 唯一与计数）
  const userRes = await exec(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`,
    [TAG, TAG],
  );
  const userId = Number(userRes.insertId);
  const reviewRes = await exec(
    `INSERT INTO review_records (uuid, user_id, title, review_time, status, created_at, updated_at)
     VALUES (UUID(), ?, ?, NOW(), 'PENDING', NOW(), NOW())`,
    [userId, TAG],
  );
  const reviewId = Number(reviewRes.insertId);

  const mode = await (reviewService as any).resolveAiReviewModeByType('STOCK', { requireEnabled: true });
  const model = await aiModelService.getDefaultEnabled();
  if (!mode || !model) throw new Error(`缺少智能体或模型: mode=${JSON.stringify(mode)}, model=${JSON.stringify(model)}`);

  const prompt = [
    '【任务】持仓总览复盘。只输出总览，不要逐股长文。',
    '【输出 JSON 顶层字段】summary、overallAnalysis、eventReview、suggestions；stocks 必须为 []。',
    'eventReview 为数组；无【关注事件】输入时输出 []。',
    '【权威行情｜price/changePct/volume/dataDate 禁止编造假日期】',
    '代码 | 名称 | 数量 | 成本价 | 现价',
    '600519 | 贵州茅台 | 100 | 1400.000 | 1453.000',
    '复盘交易日=2026-11-06',
  ].join('\n');

  const runOverview = async () =>
    (reviewService as any).runOverviewAiStep(userId, reviewId, mode, model, prompt);

  // ===================== 1. 关态 =====================
  await setConfig('ai_workflow_enabled', 'false');
  await setConfig('ai_workflow_rollout_user_ids', '');
  await setConfig('ai_workflow_review_overview_enabled', 'false');
  const beforeOff = await counts();
  const offStarted = Date.now();
  const offResult = await runOverview();
  const offDuration = Date.now() - offStarted;
  const afterOff = await counts();
  const delta = (a: any, b: any) => Object.fromEntries(Object.keys(a).map((k) => [k, b[k] - a[k]]));
  console.log('[关态]', JSON.stringify({
    durationMs: offDuration,
    returnKeys: Object.keys(offResult || {}).sort(),
    parseStatus: offResult?.parseStatus,
    parseResultKeys: shapeKeys(offResult?.parseResult),
    llmCallCount: offResult?.llmCallCount ?? null,
    writeDeltas: delta(beforeOff, afterOff),
    workflowRunsForBiz: await count('SELECT COUNT(*) n FROM ai_workflow_runs WHERE biz_key = ?', [`review_overview:${reviewId}`]),
  }));

  // ===================== 2. legacy 自比（噪声基线） =====================
  const legacy2 = await runOverview();
  const legacy1Parsed = offResult?.parseResult ?? null;
  const legacy2Parsed = legacy2?.parseResult ?? null;
  const baselineDiff = diffKeys(shapeKeys(legacy1Parsed), shapeKeys(legacy2Parsed));
  console.log('[噪声基线 legacy vs legacy]', JSON.stringify({
    keys1: shapeKeys(legacy1Parsed),
    keys2: shapeKeys(legacy2Parsed),
    diff: baselineDiff,
  }));

  // ===================== 3. 开态真跑 =====================
  await setConfig('ai_workflow_enabled', 'true');
  await setConfig('ai_workflow_rollout_user_ids', String(userId));
  await setConfig('ai_workflow_review_overview_enabled', 'true');
  const beforeOn = await counts();
  const onStarted = Date.now();
  const onResult = await runOverview();
  const onDuration = Date.now() - onStarted;
  const afterOn = await counts();
  const onRun = (await q<any>(
    `SELECT id, status, total_steps, llm_calls, prompt_tokens, completion_tokens, cost_yuan, duration_ms, fallback_used, error_code, shadow_mode
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`review_overview:${reviewId}`],
  ))[0];
  const onSteps = onRun
    ? await q<any>(
      `SELECT node_key, node_type, status, seq, iteration_no, iteration_key, parent_step_id, error_message, duration_ms, write_effect
       FROM ai_workflow_step_runs WHERE run_id = ? ORDER BY seq`,
      [onRun.id],
    )
    : [];
  console.log('[开态]', JSON.stringify({
    durationMs: onDuration,
    returnKeys: Object.keys(onResult || {}).sort(),
    parseStatus: onResult?.parseStatus,
    parseResultKeys: shapeKeys(onResult?.parseResult),
    aiOutcome: onResult?.aiOutcome ?? null,
    llmCallCount: onResult?.llmCallCount ?? null,
    writeDeltas: delta(beforeOn, afterOn),
    run: onRun,
    steps: onSteps,
  }));

  // ===================== 4. 新旧对照 =====================
  const forkCandidates = diffKeys(shapeKeys(legacy1Parsed), shapeKeys(onResult?.parseResult));
  const noiseSet = new Set(baselineDiff);
  const outsideNoise = forkCandidates.filter((k) => !noiseSet.has(k));
  console.log('[新旧对照]', JSON.stringify({
    legacyKeys: shapeKeys(legacy1Parsed),
    workflowKeys: shapeKeys(onResult?.parseResult),
    diff: forkCandidates,
    baselineNoise: baselineDiff,
    forkCandidates: outsideNoise,
    conclusion: outsideNoise.length === 0 ? '未观察到分叉（样本 n=2 legacy + 1 workflow，样本小，不能表述为完全一致）' : '发现基线外分叉',
  }));

  // ===================== 5. 预检 =====================
  const verRows = await q<any>(
    `SELECT v.id, v.definition, v.definition_hash FROM ai_workflow_versions v
     JOIN ai_workflows w ON w.id = v.workflow_id
     WHERE w.workflow_key = 'review_overview_v1' AND v.status = 'PUBLISHED' AND w.deleted_at IS NULL
     ORDER BY v.version_no DESC LIMIT 1`,
  );
  const ver = verRows[0];
  const originalDef = toDefText(ver.definition);
  const patchedDef = originalDef.replace(/"maxLlmCalls":\d+/, '"maxLlmCalls":0');
  if (patchedDef === originalDef) throw new Error('review_overview_v1 定义里找不到 maxLlmCalls');
  await exec(`UPDATE ai_workflow_versions SET definition = ? WHERE id = ?`, [patchedDef, ver.id]);
  const beforeQuota = await counts();
  let quotaError: any = null;
  try {
    await runOverview();
  } catch (error: any) {
    quotaError = error;
  } finally {
    await exec(`UPDATE ai_workflow_versions SET definition = ? WHERE id = ?`, [originalDef, ver.id]);
  }
  const afterQuota = await counts();
  const quotaRun = (await q<any>(
    `SELECT id, status, total_steps, llm_calls, fallback_used, error_code, error_message
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`review_overview:${reviewId}`],
  ))[0];
  const verAfter = (await q<any>(`SELECT definition, definition_hash FROM ai_workflow_versions WHERE id = ?`, [ver.id]))[0];
  console.log('[预检]', JSON.stringify({
    errorCategory: quotaError?.category ?? null,
    errorMessage: String(quotaError?.message || '').slice(0, 300),
    writeDeltas: delta(beforeQuota, afterQuota),
    run: quotaRun,
    lockedDefinition: {
      versionId: ver.id,
      hashBefore: ver.definition_hash,
      hashAfter: verAfter.definition_hash,
      definitionRestored: toDefText(verAfter.definition) === originalDef,
    },
  }));

  // ===================== 6. 清理 =====================
  const runIds = (await q<any>(`SELECT id FROM ai_workflow_runs WHERE biz_key = ?`, [`review_overview:${reviewId}`])).map((r: any) => Number(r.id));
  if (runIds.length) {
    const ph = runIds.map(() => '?').join(',');
    await exec(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (${ph})`, runIds);
    await exec(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (${ph})`, runIds);
    await exec(`DELETE FROM ai_workflow_runs WHERE id IN (${ph})`, runIds);
  }
  await exec(`DELETE FROM ai_mode_runs WHERE id > ?`, [maxModeRunIdBefore]);
  await exec(`DELETE FROM review_records WHERE user_id = ?`, [userId]);
  await exec(`DELETE FROM users WHERE id = ?`, [userId]);
  // 开关复原为默认关
  await setConfig('ai_workflow_review_overview_enabled', 'false');
  await setConfig('ai_workflow_rollout_user_ids', '');
  await setConfig('ai_workflow_enabled', 'false');

  const after = await counts();
  console.log('[清理]', JSON.stringify({
    baseline,
    after,
    deltas: delta(baseline, after),
    switches: {
      enabled: await getConfig('ai_workflow_enabled'),
      rolloutUserIds: await getConfig('ai_workflow_rollout_user_ids'),
      reviewOverview: await getConfig('ai_workflow_review_overview_enabled'),
      maxLlmCalls: await getConfig('ai_workflow_max_llm_calls'),
      fallbackPolicy: await getConfig('ai_workflow_fallback_policy'),
    },
    residueRuns: await count('SELECT COUNT(*) n FROM ai_workflow_runs WHERE biz_key = ?', [`review_overview:${reviewId}`]),
  }));

  await conn.end();
  process.exit(0);
}

main().catch(async (error) => {
  console.error('verify m3 failed', error);
  try { await conn?.end(); } catch {}
  process.exit(1);
});
