/**
 * 临时验收脚本：关注股购入检查工作流（watchlist_purchase_v1）
 * 覆盖：定义自检 / 关态 legacy / legacy 自比噪声基线 / 开态工作流 / 配额预检 / 恢复跑通 / 幂等
 * 不入库，跑完清理测试数据。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';

const TAG = `wfwp_${Date.now()}`;
const CODES = [
  { code: '601398', name: '工商银行' },
  { code: '600028', name: '中国石化' },
  { code: '000651', name: '格力电器' },
];
const CODES_IN = CODES.map((s) => `'${s.code}'`).join(',');

let conn: mysql.Connection;

async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const [rows] = await conn.query(sql, params);
  return rows as T[];
}

async function exec(sql: string, params: any[] = []): Promise<mysql.ResultSetHeader> {
  const [res] = await conn.query(sql, params);
  return res as mysql.ResultSetHeader;
}

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function createReview(userId: number, title: string): Promise<number> {
  const res = await exec(
    `INSERT INTO review_records (uuid, user_id, review_time, title, status, created_at, updated_at)
     VALUES (UUID(), ?, NOW(), ?, 'PERSONAL_REVIEWED', NOW(), NOW())`,
    [userId, title],
  );
  return Number(res.insertId);
}

async function readCheck(reviewId: number): Promise<any> {
  const rows = await q<any>('SELECT watchlist_purchase_check AS c FROM review_records WHERE id = ?', [reviewId]);
  const raw = rows[0]?.c;
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function waitDone(reviewId: number, timeoutMs = 20 * 60 * 1000): Promise<any> {
  const start = Date.now();
  let last: any = null;
  while (Date.now() - start < timeoutMs) {
    last = await readCheck(reviewId);
    if (last && last.status === 'CONFIRMED') return last;
    await sleep(3000);
  }
  throw new Error(`等待超时，最后状态=${last?.status}，items=${JSON.stringify(last?.items?.map((i: any) => i.aiSuggest))}`);
}

function itemKeys(check: any) {
  const first = check?.items?.[0] ?? {};
  return { checkKeys: Object.keys(check || {}).sort(), itemKeys: Object.keys(first).sort() };
}

/** 新旧对照：结构键一致 + 逐项建议是否分叉；分叉计数即 forkCandidates */
function compareChecks(left: any, right: any) {
  const lk = itemKeys(left);
  const rk = itemKeys(right);
  const structureSame = JSON.stringify(lk) === JSON.stringify(rk);
  const lmap = new Map((left?.items || []).map((i: any) => [i.stockCode, i]));
  let suggestDiff = 0;
  let priceDiff = 0;
  let missing = 0;
  for (const item of right?.items || []) {
    const other: any = lmap.get(item.stockCode);
    if (!other) { missing += 1; continue; }
    if (String(other.aiSuggest ?? '') !== String(item.aiSuggest ?? '')) suggestDiff += 1;
    if (Number(other.price ?? 0) !== Number(item.price ?? 0)) priceDiff += 1;
  }
  return { structureSame, itemCount: [left?.items?.length ?? 0, right?.items?.length ?? 0], suggestDiff, priceDiff, missing };
}

async function counts() {
  const [modeRuns] = await q<any>('SELECT COUNT(*) AS n FROM ai_mode_runs WHERE id > ?', [modeRunBaseline]);
  const [strat] = await q<any>(`SELECT COUNT(*) AS n FROM stock_strategy_direction WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  const [ma] = await q<any>(`SELECT COUNT(*) AS n FROM stock_ma_diff_history WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  const [wl] = await q<any>(`SELECT id, watch_score, watch_level, status, deleted_at FROM watchlist WHERE id IN (${wlIds.join(',')}) ORDER BY id`);
  return {
    modeRuns: Number(modeRuns.n),
    strategyRows: Number(strat.n),
    maRows: Number(ma.n),
    watchlist: JSON.parse(JSON.stringify(wl)),
  };
}

async function resetWatchlist() {
  await q(`UPDATE watchlist SET watch_score = 0, watch_level = 'NORMAL', status = 'WATCHING', deleted_at = NULL WHERE id IN (${wlIds.join(',')})`);
}

let userId = 0;
const wlIds: number[] = [];
let modeRunBaseline = 0;

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);
  await cleanupLeftover();
  modeRunBaseline = Number((await q<any>('SELECT COALESCE(MAX(id),0) AS n FROM ai_mode_runs'))[0].n);

  // ---------- 0. 定义自检 ----------
  const [wf] = await q<any>(`SELECT id, workflow_key, enabled, current_version_id FROM ai_workflows WHERE workflow_key='watchlist_purchase_v1' AND deleted_at IS NULL`);
  const [ver] = await q<any>('SELECT id, version_no, definition FROM ai_workflow_versions WHERE id = ?', [wf.current_version_id]);
  const def = typeof ver.definition === 'string' ? JSON.parse(ver.definition) : ver.definition;
  const [nodeRows] = await q<any>(`SELECT COUNT(*) AS n FROM ai_workflow_nodes WHERE version_id = ?`, [ver.id]);
  console.log('[0] definition', JSON.stringify({
    workflowId: wf.id, versionId: ver.id, versionNo: ver.version_no, enabled: Number(wf.enabled),
    nodes: def.nodes.map((n: any) => n.nodeKey), batch: def.nodes.find((n: any) => n.nodeType === 'batch'),
    limits: def.limits, edges: def.edges.length, nodeTableRows: Number(nodeRows.n),
  }));

  // ---------- 准备测试数据 ----------
  const u = await exec(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`,
    [TAG, TAG],
  );
  userId = Number(u.insertId);
  for (const s of CODES) {
    const r = await exec(
      `INSERT INTO watchlist (uuid, user_id, stock_code, stock_name, source, status, watch_score, watch_level, created_at, updated_at)
       VALUES (UUID(), ?, ?, ?, 'MANUAL', 'WATCHING', 0, 'NORMAL', NOW(), NOW())`,
      [userId, s.code, s.name],
    );
    wlIds.push(Number(r.insertId));
  }
  console.log('[setup]', JSON.stringify({ userId, wlIds, switches: await readSwitches() }));

  // ---------- 1. 关态 legacy ----------
  await resetWatchlist();
  const reviewA = await createReview(userId, `${TAG}_legacy_A`);
  const baseA = await counts();
  const tA = Date.now();
  await reviewService.runWatchlistPurchaseCheckAi(userId, reviewA);
  const checkA = await waitDone(reviewA);
  const afterA = await counts();
  console.log('[1] 关态 legacy A', JSON.stringify({
    status: checkA.status,
    items: checkA.items.length,
    suggests: checkA.items.map((i: any) => i.aiSuggest),
    keys: itemKeys(checkA),
    llmCalls: afterA.modeRuns - baseA.modeRuns,
    strategyRows: afterA.strategyRows - baseA.strategyRows,
    maRows: afterA.maRows - baseA.maRows,
    watchlist: afterA.watchlist,
    ms: Date.now() - tA,
  }));

  // ---------- 2. legacy 自比（噪声基线） ----------
  await resetWatchlist();
  const reviewB = await createReview(userId, `${TAG}_legacy_B`);
  const baseB = await counts();
  await reviewService.runWatchlistPurchaseCheckAi(userId, reviewB);
  const checkB = await waitDone(reviewB);
  const afterB = await counts();
  console.log('[2] 关态 legacy B(噪声基线)', JSON.stringify({
    status: checkB.status,
    items: checkB.items.length,
    suggests: checkB.items.map((i: any) => i.aiSuggest),
    llmCalls: afterB.modeRuns - baseB.modeRuns,
    strategyRows: afterB.strategyRows - baseB.strategyRows,
    maRows: afterB.maRows - baseB.maRows,
    watchlist: afterB.watchlist,
    keysSameAsA: JSON.stringify(itemKeys(checkB)) === JSON.stringify(itemKeys(checkA)),
  }));

  // ---------- 3. 开态工作流 ----------
  await setSwitches({ total: 'true', users: String(userId), link: 'true' });
  await resetWatchlist();
  const reviewC = await createReview(userId, `${TAG}_wf_C`);
  const baseC = await counts();
  const tC = Date.now();
  await reviewService.runWatchlistPurchaseCheckAi(userId, reviewC);
  const checkC = await waitDone(reviewC);
  const afterC = await counts();
  const [runC] = await q<any>(
    `SELECT id, run_no, status, total_steps, llm_calls, cost_yuan, duration_ms, error_code, error_message
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`watchlist_purchase:${reviewC}`],
  );
  const [traces] = await q<any>(`SELECT node_key, COUNT(*) AS n FROM ai_workflow_step_runs WHERE run_id = ? GROUP BY node_key ORDER BY node_key`, [runC.id]);
  console.log('[3] 开态工作流 C', JSON.stringify({
    run: runC,
    traces,
    status: checkC.status,
    items: checkC.items.length,
    suggests: checkC.items.map((i: any) => i.aiSuggest),
    keys: itemKeys(checkC),
    keysSameAsA: JSON.stringify(itemKeys(checkC)) === JSON.stringify(itemKeys(checkA)),
    llmCalls: afterC.modeRuns - baseC.modeRuns,
    strategyRows: afterC.strategyRows - baseC.strategyRows,
    maRows: afterC.maRows - baseC.maRows,
    watchlist: afterC.watchlist,
    ms: Date.now() - tC,
  }));

  // ---------- 3.1 新旧对照 ----------
  console.log('[3.1] 对照', JSON.stringify({
    legacyA_vs_legacyB: compareChecks(checkA, checkB),
    legacyA_vs_workflowC: compareChecks(checkA, checkC),
  }));

  // ---------- 4. 配额预检：临时 maxLlmCalls=1 ----------
  const originalDefinition = JSON.stringify(def);
  const patch = JSON.parse(originalDefinition);
  patch.limits.maxLlmCalls = 1;
  await q('UPDATE ai_workflow_versions SET definition = ? WHERE id = ?', [JSON.stringify(patch), ver.id]);
  try {
    const reviewD = await createReview(userId, `${TAG}_quota_D`);
    const baseD = await counts();
    const tD = Date.now();
    await reviewService.runWatchlistPurchaseCheckAi(userId, reviewD);
    const checkD = await waitDone(reviewD);
    const afterD = await counts();
    const [runD] = await q<any>(
      `SELECT id, status, total_steps, llm_calls, error_code, error_message FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
      [`watchlist_purchase:${reviewD}`],
    );
    console.log('[4] 配额预检 D(maxLlmCalls=1)', JSON.stringify({
      run: runD,
      llmCallsDelta: afterD.modeRuns - baseD.modeRuns,
      fallbackToLegacy: (afterD.modeRuns - baseD.modeRuns) > 0,
      status: checkD.status,
      reasons: checkD.items.map((i: any) => String(i.aiReason || '').slice(0, 90)),
      ms: Date.now() - tD,
    }));
  } finally {
    await q('UPDATE ai_workflow_versions SET definition = ? WHERE id = ?', [originalDefinition, ver.id]);
  }

  // ---------- 5. 恢复 48 再跑通 ----------
  await resetWatchlist();
  const reviewE = await createReview(userId, `${TAG}_wf_E`);
  const baseE = await counts();
  await reviewService.runWatchlistPurchaseCheckAi(userId, reviewE);
  const checkE = await waitDone(reviewE);
  const afterE = await counts();
  const [runE] = await q<any>(
    `SELECT id, status, total_steps, llm_calls, cost_yuan, error_code, error_message FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`watchlist_purchase:${reviewE}`],
  );
  console.log('[5] 恢复 maxLlmCalls=48 再跑', JSON.stringify({
    run: runE, status: checkE.status, suggests: checkE.items.map((i: any) => i.aiSuggest),
    llmCalls: afterE.modeRuns - baseE.modeRuns,
  }));

  // ---------- 6. 业务幂等：同一 review 二次确认 ----------
  const before6 = await counts();
  const itemsC = JSON.parse(JSON.stringify(checkC.items));
  await (reviewService as any).finalizeWatchlistPurchaseCheckConfirmed(reviewC, itemsC, userId);
  const after6 = await counts();
  console.log('[6] 同 review 二次 finalize', JSON.stringify({
    watchlistBefore: before6.watchlist,
    watchlistAfter: after6.watchlist,
    strategyDelta: after6.strategyRows - before6.strategyRows,
    maDelta: after6.maRows - before6.maRows,
    reviewRows: Number((await q<any>('SELECT COUNT(*) AS n FROM review_records WHERE id = ?', [reviewC]))[0].n),
  }));

  // ---------- 7. 清理 ----------
  await setSwitches({ total: 'false', users: '', link: 'false' });
  console.log('[7] 开关复原', JSON.stringify(await readSwitches()));
  await cleanup();
  console.log('[done]');
  await conn.end();
}

async function cleanup() {
  await q(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [userId]);
  await q(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [userId]);
  await q(`DELETE FROM ai_workflow_idempotency WHERE idem_key LIKE 'watchlist_purchase:%'`);
  await q('DELETE FROM ai_workflow_runs WHERE trigger_user_id = ?', [userId]);
  await q('DELETE FROM ai_mode_runs WHERE id > ?', [modeRunBaseline]);
  await q('DELETE FROM review_records WHERE user_id = ?', [userId]);
  await q('DELETE FROM watchlist WHERE user_id = ?', [userId]);
  await q(`DELETE FROM stock_strategy_direction WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  await q(`DELETE FROM stock_ma_diff_history WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  await q('DELETE FROM users WHERE id = ?', [userId]);
}

/** 清理上次异常中断残留的测试用户（username 前缀固定） */
async function cleanupLeftover() {
  const rows = await q<any>(`SELECT id FROM users WHERE username LIKE 'wfwp_%'`);
  for (const r of rows) {
    const uid = Number(r.id);
    await q(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [uid]);
    await q(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [uid]);
    await q('DELETE FROM ai_workflow_runs WHERE trigger_user_id = ?', [uid]);
    await q('DELETE FROM review_records WHERE user_id = ?', [uid]);
    await q('DELETE FROM watchlist WHERE user_id = ?', [uid]);
    await q('DELETE FROM users WHERE id = ?', [uid]);
  }
  if (rows.length) console.log(`[cleanupLeftover] users=${rows.map((r: any) => r.id).join(',')}`);
}

async function readSwitches() {
  const rows = await q<any>(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_watchlist_purchase_enabled')`,
  );
  return rows.reduce((acc: any, r: any) => ((acc[r.config_key] = r.config_value), acc), {});
}

const originalSwitches = { total: '', users: '', link: '' };
async function setSwitches(v: { total: string; users: string; link: string }) {
  if (!originalSwitches.total && !originalSwitches.users && !originalSwitches.link) {
    const cur = await readSwitches();
    originalSwitches.total = cur.ai_workflow_enabled ?? '';
    originalSwitches.users = cur.ai_workflow_rollout_user_ids ?? '';
    originalSwitches.link = cur.ai_workflow_watchlist_purchase_enabled ?? '';
  }
  await q(`UPDATE sys_configs SET config_value = ?, updated_at = NOW() WHERE config_key = 'ai_workflow_enabled'`, [v.total]);
  await q(`UPDATE sys_configs SET config_value = ?, updated_at = NOW() WHERE config_key = 'ai_workflow_rollout_user_ids'`, [v.users]);
  await q(`UPDATE sys_configs SET config_value = ?, updated_at = NOW() WHERE config_key = 'ai_workflow_watchlist_purchase_enabled'`, [v.link]);
}

main().catch(async (e) => {
  console.error('FAILED', e);
  try {
    if (userId) await cleanup();
    await setSwitches({ total: 'false', users: '', link: 'false' });
  } catch (e2) {
    console.error('cleanup failed', e2);
  }
  process.exit(1);
});
