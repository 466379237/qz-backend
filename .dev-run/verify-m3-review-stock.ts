/**
 * M3 第二条：复盘逐股（review_stock_v1）验收（不提交）
 * 1) 关态：legacy 串行跑一次（2 只持仓），记录结构键 / 真实 LLM 调用数 / 写库行数
 * 2) 开态：三层灰度开，batch 扇出真跑一次（2 只持仓），记录 run 状态/步数/迭代/调用/金额/写库
 * 3) 关态一致性：结构键、调用次数、写库行数逐项比对
 * 4) 新旧对照：legacy 两只股票之间的结构差异作噪声基线 → workflow vs legacy 的 forkCandidates
 * 5) 预检：把定义 maxLlmCalls 降到 1（真实需求 2×5=10）→ 0 次调用被拦、不回落
 * 6) 幂等重跑：开态同一条复盘再跑一次 → 0 新增调用 / 0 新增写库
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';
import { aiModelService } from '../src/modules/data-analysis/providers/aiModel.provider.js';

const TAG = `m3rs_${Date.now()}`;
const STOCKS = [
  { code: '600519', name: '贵州茅台', qty: 100, cost: '1400.000', price: '1453.000' },
  { code: '000001', name: '平安银行', qty: 1000, cost: '11.200', price: '11.650' },
];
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
/** 真实底层 LLM 调用数：多角色模式一次 run 记 1 行，但 request_log.steps 是真实次数 */
const REAL_CALLS_SQL = `SELECT COALESCE(SUM(GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(request_log, '$.steps')), 1))), 0) n FROM ai_mode_runs WHERE id > ?`;
async function realCallsSince(maxId: number): Promise<number> {
  return count(REAL_CALLS_SQL, [maxId]);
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

function shapeKeys(value: any): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value).sort();
}
function stockShape(value: any): string[] {
  const stocks = Array.isArray(value?.stocks) ? value.stocks : [];
  if (!stocks.length) return [];
  return Object.keys(stocks[0] || {}).sort();
}
function diffKeys(a: string[], b: string[]): string[] {
  const setA = new Set(a);
  const setB = new Set(b);
  const out: string[] = [];
  for (const k of setA) if (!setB.has(k)) out.push(`-${k}`);
  for (const k of setB) if (!setA.has(k)) out.push(`+${k}`);
  return out.sort();
}

async function createReview(userId: number, title: string, opts?: { seedSummary?: boolean }): Promise<number> {
  const reviewRes = await exec(
    `INSERT INTO review_records (uuid, user_id, title, review_time, status, ai_review_result, created_at, updated_at)
     VALUES (UUID(), ?, ?, NOW(), 'PERSONAL_REVIEWED', ?, NOW(), NOW())`,
    [userId, title, opts?.seedSummary ? JSON.stringify({ summary: { date: '2026-11-06', totalCount: STOCKS.length }, stocks: [], suggestions: [], eventReview: [] }) : null],
  );
  const reviewId = Number(reviewRes.insertId);
  for (const s of STOCKS) {
    await exec(
      `INSERT INTO review_holdings (uuid, review_id, stock_code, stock_name, quantity, cost_price, latest_price, created_at, updated_at)
       VALUES (UUID(), ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [reviewId, s.code, s.name, s.qty, s.cost, s.price],
    );
  }
  return reviewId;
}

async function readReview(reviewId: number) {
  return (await q<any>(`SELECT id, status, ai_review_result FROM review_records WHERE id = ?`, [reviewId]))[0];
}

async function writeStats(userId: number, reviewId: number) {
  return {
    holdingsAi: await count(`SELECT COUNT(*) n FROM review_holdings WHERE review_id = ? AND ai_analysis IS NOT NULL`, [reviewId]),
    maDiff: await count(`SELECT COUNT(*) n FROM stock_ma_diff_history WHERE user_id = ?`, [userId]),
    strategyDirs: await count(
      `SELECT COUNT(*) n FROM stock_strategy_direction WHERE stock_code IN (?,?)`,
      [STOCKS[0].code, STOCKS[1].code],
    ),
  };
}

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);

  const mode = await (reviewService as any).resolveAiReviewModeByType('STOCK', { requireEnabled: true });
  const model = await aiModelService.getDefaultEnabled();
  if (!mode || !model) throw new Error(`缺少智能体或模型: mode=${JSON.stringify(mode)}, model=${JSON.stringify(model)}`);

  const userRes = await exec(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`,
    [TAG, TAG],
  );
  const userId = Number(userRes.insertId);
  const maxModeRunIdBefore = await count('SELECT COALESCE(MAX(id),0) n FROM ai_mode_runs');
  const baseRealCalls = await realCallsSince(maxModeRunIdBefore);
  const beforeAll = {
    workflowRuns: await count('SELECT COUNT(*) n FROM ai_workflow_runs'),
    stepRuns: await count('SELECT COUNT(*) n FROM ai_workflow_step_runs'),
    runVars: await count('SELECT COUNT(*) n FROM ai_workflow_run_vars'),
    modeRuns: await count('SELECT COUNT(*) n FROM ai_mode_runs'),
  };
  console.log('[基线-前]', JSON.stringify(beforeAll));
  console.log('[模式]', JSON.stringify({ id: mode.id, runMode: mode.runMode, model: model.id }));

  // ===================== 1. 关态 =====================
  await setConfig('ai_workflow_enabled', 'false');
  await setConfig('ai_workflow_rollout_user_ids', '');
  await setConfig('ai_workflow_review_stock_enabled', 'false');
  const offReviewId = await createReview(userId, `${TAG}_off`);
  const offModeBefore = await count('SELECT COUNT(*) n FROM ai_mode_runs WHERE id > ?', [maxModeRunIdBefore]);
  const offStarted = Date.now();
  await (reviewService as any).runAiAnalysis(userId, offReviewId);
  const offDuration = Date.now() - offStarted;
  const offRealTotal = await realCallsSince(maxModeRunIdBefore);
  const offModeRows = await count('SELECT COUNT(*) n FROM ai_mode_runs WHERE id > ?', [maxModeRunIdBefore]) - offModeBefore;
  const offModeCalls = offRealTotal - baseRealCalls;
  const offRec = await readReview(offReviewId);
  const offParsed = typeof offRec.ai_review_result === 'string' ? JSON.parse(offRec.ai_review_result) : offRec.ai_review_result;
  console.log('[关态]', JSON.stringify({
    durationMs: offDuration,
    status: offRec.status,
    resultKeys: shapeKeys(offParsed),
    stockKeys: stockShape(offParsed),
    stocks: Array.isArray(offParsed?.stocks) ? offParsed.stocks.length : 0,
    llmCalls: offModeCalls,
    llmCallRows: offModeRows,
    writes: await writeStats(userId, offReviewId),
  }));

  // 噪声基线：legacy 同一次 run 内两只股票的结构差异
  const noise =
    Array.isArray(offParsed?.stocks) && offParsed.stocks.length >= 2
      ? diffKeys(Object.keys(offParsed.stocks[0] || {}).sort(), Object.keys(offParsed.stocks[1] || {}).sort())
      : ['insufficient-sample'];

  // ===================== 2. 开态真跑 =====================
  await setConfig('ai_workflow_enabled', 'true');
  await setConfig('ai_workflow_rollout_user_ids', String(userId));
  await setConfig('ai_workflow_review_stock_enabled', 'true');
  const onReviewId = await createReview(userId, `${TAG}_on`);
  const onModeBefore = await count('SELECT COUNT(*) n FROM ai_mode_runs WHERE id > ?', [maxModeRunIdBefore]);
  const onStarted = Date.now();
  await (reviewService as any).runAiAnalysis(userId, onReviewId);
  const onDuration = Date.now() - onStarted;
  const onRealTotal = await realCallsSince(maxModeRunIdBefore);
  const onModeRows = await count('SELECT COUNT(*) n FROM ai_mode_runs WHERE id > ?', [maxModeRunIdBefore]) - onModeBefore;
  const onModeCalls = onRealTotal - offRealTotal;
  const onRec = await readReview(onReviewId);
  const onParsed = typeof onRec.ai_review_result === 'string' ? JSON.parse(onRec.ai_review_result) : onRec.ai_review_result;
  const run = (await q<any>(
    `SELECT id, status, total_steps, llm_calls, prompt_tokens, completion_tokens, cost_yuan, duration_ms, fallback_used, error_code
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`review_stock:${onReviewId}`],
  ))[0];
  const steps = run
    ? await q<any>(
      `SELECT node_key, node_type, status, seq, iteration_no, parent_step_id, error_message, duration_ms
       FROM ai_workflow_step_runs WHERE run_id = ? ORDER BY seq`,
      [run.id],
    )
    : [];
  const aggVars = run
    ? await q<any>(`SELECT var_name, LEFT(value_json, 400) v FROM ai_workflow_run_vars WHERE run_id = ?`, [run.id])
    : [];
  console.log('[开态]', JSON.stringify({
    durationMs: onDuration,
    status: onRec.status,
    resultKeys: shapeKeys(onParsed),
    stockKeys: stockShape(onParsed),
    stocks: Array.isArray(onParsed?.stocks) ? onParsed.stocks.length : 0,
    llmCalls: onModeCalls,
    llmCallRows: onModeRows,
    writes: await writeStats(userId, onReviewId),
    run,
    batchSteps: steps.filter((s) => s.node_type === 'batch').map((s) => ({ node: s.node_key, status: s.status, iterations: s.iteration_no })),
    promptSteps: steps.filter((s) => s.node_key === 'rsPrompt').length,
    llmSteps: steps.filter((s) => s.node_key === 'rsLlm').length,
    failedSteps: steps.filter((s) => s.status !== 'SUCCESS' && s.status !== 'SKIPPED').map((s) => ({ node: s.node_key, status: s.status, error: s.error_message })),
    runVars: aggVars,
  }));

  // ===================== 3. 关态一致性 =====================
  console.log('[关态一致性]', JSON.stringify({
    resultKeyDiff: diffKeys(shapeKeys(offParsed), shapeKeys(onParsed)),
    stockKeyDiff: diffKeys(stockShape(offParsed), stockShape(onParsed)),
    llmCalls: { legacy: offModeCalls, workflow: onModeCalls },
    writes: { legacy: await writeStats(userId, offReviewId), workflow: await writeStats(userId, onReviewId) },
  }));

  // ===================== 4. 新旧对照 =====================
  const forkCandidates = diffKeys(stockShape(offParsed), stockShape(onParsed));
  const noiseSet = new Set(noise);
  const outsideNoise = forkCandidates.filter((k) => !noiseSet.has(k));
  console.log('[新旧对照]', JSON.stringify({
    legacyStockKeys: stockShape(offParsed),
    workflowStockKeys: stockShape(onParsed),
    diff: forkCandidates,
    baselineNoise: noise,
    forkCandidates: outsideNoise,
    conclusion: outsideNoise.length === 0
      ? '未观察到分叉（legacy n=2 股 + workflow n=2 股，样本小，不能表述为完全一致）'
      : '发现基线外分叉',
  }));

  // ===================== 5. 幂等重跑（开态同一条 review） =====================
  const beforeRe = {
    modeRuns: await realCallsSince(maxModeRunIdBefore),
    runs: await count('SELECT COUNT(*) n FROM ai_workflow_runs WHERE biz_key = ?', [`review_stock:${onReviewId}`]),
    holdingsUpdated: await count(`SELECT COUNT(*) n FROM review_holdings WHERE review_id = ? AND ai_analysis IS NOT NULL`, [onReviewId]),
  };
  await (reviewService as any).runAiAnalysis(userId, onReviewId);
  const afterRe = {
    modeRuns: await realCallsSince(maxModeRunIdBefore),
    runs: await count('SELECT COUNT(*) n FROM ai_workflow_runs WHERE biz_key = ?', [`review_stock:${onReviewId}`]),
    holdingsUpdated: await count(`SELECT COUNT(*) n FROM review_holdings WHERE review_id = ? AND ai_analysis IS NOT NULL`, [onReviewId]),
  };
  console.log('[幂等重跑]', JSON.stringify({ beforeRe, afterRe, delta: { modeRuns: afterRe.modeRuns - beforeRe.modeRuns, runs: afterRe.runs - beforeRe.runs, holdingsUpdated: afterRe.holdingsUpdated - beforeRe.holdingsUpdated } }));

  // ===================== 6. 预检：maxLlmCalls=1，真实需求 2×5=10 =====================
  const quotaReviewId = await createReview(userId, `${TAG}_quota`, { seedSummary: true });
  const verRows = await q<any>(
    `SELECT v.id, v.definition, v.definition_hash FROM ai_workflow_versions v
     JOIN ai_workflows w ON w.id = v.workflow_id
     WHERE w.workflow_key = 'review_stock_v1' AND v.status = 'PUBLISHED' AND w.deleted_at IS NULL
     ORDER BY v.version_no DESC LIMIT 1`,
  );
  const ver = verRows[0];
  const originalDef = toDefText(ver.definition);
  const patchedDef = originalDef.replace(/"maxLlmCalls":\d+/, '"maxLlmCalls":1');
  if (patchedDef === originalDef) throw new Error('review_stock_v1 定义里找不到 maxLlmCalls');
  await exec(`UPDATE ai_workflow_versions SET definition = ? WHERE id = ?`, [patchedDef, ver.id]);
  const quotaModeBefore = await realCallsSince(maxModeRunIdBefore);
  let quotaError: any = null;
  try {
    await (reviewService as any).runAiAnalysis(userId, quotaReviewId);
  } catch (error: any) {
    quotaError = error;
  } finally {
    await exec(`UPDATE ai_workflow_versions SET definition = ? WHERE id = ?`, [originalDef, ver.id]);
  }
  const quotaModeCalls = await realCallsSince(maxModeRunIdBefore) - quotaModeBefore;
  const quotaRun = (await q<any>(
    `SELECT id, status, total_steps, llm_calls, fallback_used, error_code, error_message
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`review_stock:${quotaReviewId}`],
  ))[0];
  const verAfter = (await q<any>(`SELECT definition, definition_hash FROM ai_workflow_versions WHERE id = ?`, [ver.id]))[0];
  console.log('[预检]', JSON.stringify({
    errorCategory: quotaError?.category ?? null,
    errorMessage: String(quotaError?.message || '').slice(0, 240),
    llmCalls: quotaModeCalls,
    run: quotaRun,
    lockedDefinition: {
      versionId: ver.id,
      hashBefore: ver.definition_hash,
      hashAfter: verAfter.definition_hash,
      restored: toDefText(verAfter.definition) === originalDef,
    },
  }));

  // ===================== 7. 清理 =====================
  await setConfig('ai_workflow_review_stock_enabled', 'false');
  await setConfig('ai_workflow_rollout_user_ids', '');
  await setConfig('ai_workflow_enabled', 'false');
  const runIds = (await q<any>(`SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?`, [userId])).map((r: any) => Number(r.id));
  if (runIds.length) {
    const ph = runIds.map(() => '?').join(',');
    await exec(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (${ph})`, runIds);
    await exec(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (${ph})`, runIds);
    await exec(`DELETE FROM ai_workflow_runs WHERE id IN (${ph})`, runIds);
  }
  await exec(`DELETE FROM ai_mode_runs WHERE id > ?`, [maxModeRunIdBefore]);
  const reviewIds = [offReviewId, onReviewId, quotaReviewId];
  const ph2 = reviewIds.map(() => '?').join(',');
  await exec(`DELETE FROM review_holdings WHERE review_id IN (${ph2})`, reviewIds);
  await exec(`DELETE FROM review_records WHERE id IN (${ph2})`, reviewIds);
  await exec(`DELETE FROM users WHERE id = ?`, [userId]);

  console.log('[清理]', JSON.stringify({
    switches: {
      enabled: await getConfig('ai_workflow_enabled'),
      rolloutUserIds: await getConfig('ai_workflow_rollout_user_ids'),
      reviewStock: await getConfig('ai_workflow_review_stock_enabled'),
      maxLlmCalls: await getConfig('ai_workflow_max_llm_calls'),
      fallbackPolicy: await getConfig('ai_workflow_fallback_policy'),
    },
    residue: {
      users: await count('SELECT COUNT(*) n FROM users WHERE id = ?', [userId]),
      reviews: await count(`SELECT COUNT(*) n FROM review_records WHERE id IN (${ph2})`, reviewIds),
      holdings: await count(`SELECT COUNT(*) n FROM review_holdings WHERE review_id IN (${ph2})`, reviewIds),
      workflowRuns: await count('SELECT COUNT(*) n FROM ai_workflow_runs'),
      stepRuns: await count('SELECT COUNT(*) n FROM ai_workflow_step_runs'),
      runVars: await count('SELECT COUNT(*) n FROM ai_workflow_run_vars'),
      modeRuns: await count('SELECT COUNT(*) n FROM ai_mode_runs'),
    },
    baseline: beforeAll,
  }));

  await conn.end();
  process.exit(0);
}

main().catch(async (error) => {
  console.error('verify review_stock failed', error);
  try { await conn?.end(); } catch {}
  process.exit(1);
});
