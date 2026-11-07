/**
 * 配额口径修复验收（不提交）
 * 1) 复盘总览 maxLlmCalls=5（多角色真实 5 次）→ 正常跑通
 * 2) 同一模式下 maxLlmCalls=4 → 预检 0 次调用被拦（不是跑到第 4 次）
 * 3) 调用方不传 expectedLlmCalls 时，引擎按模式 K 静态推算也必须得到 5（source=estimate）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';
import { aiModelService } from '../src/modules/data-analysis/providers/aiModel.provider.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';

const TAG = `quota_${Date.now()}`;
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
async function setConfig(key: string, value: string) {
  await exec(
    `INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, enabled, created_at, updated_at)
     VALUES (UUID(), ?, ?, ?, 'ai_workflow', 1, NOW(), NOW())
     ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), deleted_at = NULL, enabled = 1`,
    [key, value, key],
  );
}
const toDefText = (v: any) => (typeof v === 'string' ? v : JSON.stringify(v));

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);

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
  if (!mode || !model) throw new Error('缺少可用模式/模型');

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

  await setConfig('ai_workflow_enabled', 'true');
  await setConfig('ai_workflow_rollout_user_ids', String(userId));
  await setConfig('ai_workflow_review_overview_enabled', 'true');

  const ver = (await q<any>(
    `SELECT v.id, v.definition, v.definition_hash FROM ai_workflow_versions v
     JOIN ai_workflows w ON w.id = v.workflow_id
     WHERE w.workflow_key = 'review_overview_v1' AND v.status = 'PUBLISHED' AND w.deleted_at IS NULL
     ORDER BY v.version_no DESC LIMIT 1`,
  ))[0];
  const originalDef = toDefText(ver.definition);
  const originalHash = String(ver.definition_hash);

  const modeRunsBefore = await count('SELECT COALESCE(MAX(id),0) n FROM ai_mode_runs');

  // ===== 1) 配额 5：正常跑通 =====
  const t1 = Date.now();
  const result5 = await runOverview();
  const run5 = (await q<any>(
    `SELECT id, status, total_steps, llm_calls, cost_yuan, error_code FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`review_overview:${reviewId}`],
  ))[0];
  console.log('[1 配额5]', JSON.stringify({
    durationMs: Date.now() - t1,
    llmCallCount: result5?.llmCallCount ?? null,
    parseStatus: result5?.parseStatus ?? null,
    run: run5,
    modeRunsDelta: (await count('SELECT COALESCE(MAX(id),0) n FROM ai_mode_runs')) - modeRunsBefore,
  }));

  // ===== 2) 配额 4：调用方传真实 5 次 → 预检 0 调用拦截 =====
  const def4 = originalDef.replace(/"maxLlmCalls":\d+/, '"maxLlmCalls":4');
  if (def4 === originalDef) throw new Error('定义里找不到 maxLlmCalls');
  await exec('UPDATE ai_workflow_versions SET definition = ? WHERE id = ?', [def4, ver.id]);
  const before4 = await count('SELECT COALESCE(MAX(id),0) n FROM ai_mode_runs');
  let err4: any = null;
  try {
    await runOverview();
  } catch (error: any) {
    err4 = error;
  }
  const run4 = (await q<any>(
    `SELECT id, status, total_steps, llm_calls, fallback_used, error_code, error_message
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`review_overview:${reviewId}`],
  ))[0];
  console.log('[2 配额4-调用方]', JSON.stringify({
    errorCategory: err4?.category ?? null,
    errorCode: err4?.errorCode ?? null,
    errorMessage: String(err4?.message || '').slice(0, 400),
    run: run4,
    modeRunsDelta: (await count('SELECT COALESCE(MAX(id),0) n FROM ai_mode_runs')) - before4,
  }));

  // ===== 3) 配额 4 且调用方不传 expected：引擎按模式 K 静态推算仍须为 5 =====
  const beforeEst = await count('SELECT COALESCE(MAX(id),0) n FROM ai_mode_runs');
  let errEst: any = null;
  try {
    await runWorkflow({
      workflowKey: 'review_overview_v1',
      userId,
      triggerType: 'API',
      input: { modeId: mode.id, modelId: model.id, input: prompt },
      bizKey: `review_overview_quota_est:${reviewId}`,
    });
  } catch (error: any) {
    errEst = error;
  }
  const runEst = (await q<any>(
    `SELECT id, status, total_steps, llm_calls, error_code, error_message
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`review_overview_quota_est:${reviewId}`],
  ))[0];
  console.log('[3 配额4-引擎推算]', JSON.stringify({
    errorCode: errEst?.errorCode ?? null,
    errorMessage: String(errEst?.message || '').slice(0, 400),
    run: runEst,
    modeRunsDelta: (await count('SELECT COALESCE(MAX(id),0) n FROM ai_mode_runs')) - beforeEst,
  }));

  // ===== 恢复定义（含 hash） =====
  await exec('UPDATE ai_workflow_versions SET definition = ?, definition_hash = ? WHERE id = ?', [originalDef, originalHash, ver.id]);

  // ===== 清理 =====
  const runIds = (await q<any>(
    `SELECT id FROM ai_workflow_runs WHERE biz_key IN (?, ?)`,
    [`review_overview:${reviewId}`, `review_overview_quota_est:${reviewId}`],
  )).map((r) => Number(r.id));
  for (const id of runIds) {
    await exec('DELETE FROM ai_workflow_step_runs WHERE run_id = ?', [id]);
    await exec('DELETE FROM ai_workflow_run_vars WHERE run_id = ?', [id]);
    try { await exec('DELETE FROM ai_workflow_write_claims WHERE run_id = ?', [id]); } catch {}
  }
  if (runIds.length) {
    await exec(`DELETE FROM ai_workflow_runs WHERE id IN (${runIds.map(() => '?').join(',')})`, runIds);
  }
  await exec('DELETE FROM ai_mode_runs WHERE id > ?', [modeRunsBefore]);
  await exec('DELETE FROM review_records WHERE id = ?', [reviewId]);
  await exec('DELETE FROM users WHERE id = ?', [userId]);

  // 测试后开关复原为关
  await setConfig('ai_workflow_enabled', 'false');
  await setConfig('ai_workflow_rollout_user_ids', '');
  await setConfig('ai_workflow_review_overview_enabled', 'false');

  const afterCleanup = {
    leftoverRuns: await count('SELECT COUNT(*) n FROM ai_workflow_runs WHERE biz_key IN (?, ?)', [`review_overview:${reviewId}`, `review_overview_quota_est:${reviewId}`]),
    leftoverUser: await count('SELECT COUNT(*) n FROM users WHERE id = ?', [userId]),
    leftoverReview: await count('SELECT COUNT(*) n FROM review_records WHERE id = ?', [reviewId]),
    defRestored: (await q<any>('SELECT definition, definition_hash FROM ai_workflow_versions WHERE id = ?', [ver.id]))[0],
  };
  console.log('[清理]', JSON.stringify(afterCleanup));
  await conn.end();
  process.exit(0);
}

main().catch(async (error) => {
  console.error('[FATAL]', error);
  try { await conn?.end(); } catch {}
  process.exit(1);
});
