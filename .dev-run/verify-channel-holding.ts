/**
 * 临时验收脚本：渠道商持仓检查工作流（channel_holding_v1）
 * 覆盖：定义自检 / 关态 legacy / legacy 自比噪声基线 / 开态工作流 / 新旧对照
 *      / 配额预检 / 恢复跑通 / 写库幂等 / 开关复原 / 数据清理
 * 不入库（测试数据跑完删除）。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';

const TAG = `wfch_${Date.now()}`;
const CODES = [
  { code: '601398', name: '工商银行' },
  { code: '600028', name: '中国石化' },
  { code: '000651', name: '格力电器' },
];
const CODES_IN = CODES.map((s) => `'${s.code}'`).join(',');

let conn: mysql.Connection;
let userId = 0;
let channelId = 0;
const stockIds: number[] = [];
let modeRunBaseline = 0;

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
  const rows = await q<any>('SELECT channel_holding_check AS c FROM review_records WHERE id = ?', [reviewId]);
  const raw = rows[0]?.c;
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function waitDone(reviewId: number, timeoutMs = 20 * 60 * 1000): Promise<any> {
  const start = Date.now();
  let last: any = null;
  while (Date.now() - start < timeoutMs) {
    last = await readCheck(reviewId);
    if (last && (last.status === 'AI_DONE' || last.status === 'CONFIRMED')) return last;
    await sleep(3000);
  }
  throw new Error(`等待超时，最后状态=${last?.status}，items=${JSON.stringify(last?.items?.map((i: any) => i.aiSuggest))}`);
}

function itemKeys(check: any) {
  const first = check?.items?.[0] ?? {};
  return { checkKeys: Object.keys(check || {}).sort(), itemKeys: Object.keys(first).sort() };
}

/** 新旧对照：结构键 + 逐项建议/价格是否分叉；分叉计数即 forkCandidates */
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
  return {
    structureSame,
    itemCount: [left?.items?.length ?? 0, right?.items?.length ?? 0],
    suggestDiff,
    priceDiff,
    missing,
    outcomeKeys: [
      (left?.items || []).map((i: any) => i.aiOutcome?.status ?? 'NONE'),
      (right?.items || []).map((i: any) => i.aiOutcome?.status ?? 'NONE'),
    ],
  };
}

/** 每轮前清空战法/MA 副作用，让「本轮写库行数」可比（否则 upsert 会把第二轮记成 0） */
async function resetSideEffects() {
  await q(`DELETE FROM stock_strategy_direction WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  await q(`DELETE FROM stock_ma_diff_history WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
}

async function counts() {
  const [modeRuns] = await q<any>('SELECT COUNT(*) AS n FROM ai_mode_runs WHERE id > ?', [modeRunBaseline]);
  const [strat] = await q<any>(`SELECT COUNT(*) AS n FROM stock_strategy_direction WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  const [ma] = await q<any>(`SELECT COUNT(*) AS n FROM stock_ma_diff_history WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  const [rev] = await q<any>('SELECT COUNT(*) AS n FROM review_records WHERE user_id = ?', [userId]);
  return {
    modeRuns: Number(modeRuns.n),
    strategyRows: Number(strat.n),
    maRows: Number(ma.n),
    reviewRows: Number(rev.n),
  };
}

async function readSwitches() {
  const rows = await q<any>(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_channel_holding_enabled')`,
  );
  return rows.reduce((acc: any, r: any) => ((acc[r.config_key] = r.config_value), acc), {});
}

const originalSwitches = { total: '', users: '', link: '' };
async function setSwitches(v: { total: string; users: string; link: string }) {
  if (!originalSwitches.total && !originalSwitches.users && !originalSwitches.link) {
    const cur = await readSwitches();
    originalSwitches.total = cur.ai_workflow_enabled ?? '';
    originalSwitches.users = cur.ai_workflow_rollout_user_ids ?? '';
    originalSwitches.link = cur.ai_workflow_channel_holding_enabled ?? '';
  }
  await q(`UPDATE sys_configs SET config_value = ?, updated_at = NOW() WHERE config_key = 'ai_workflow_enabled'`, [v.total]);
  await q(`UPDATE sys_configs SET config_value = ?, updated_at = NOW() WHERE config_key = 'ai_workflow_rollout_user_ids'`, [v.users]);
  await q(`UPDATE sys_configs SET config_value = ?, updated_at = NOW() WHERE config_key = 'ai_workflow_channel_holding_enabled'`, [v.link]);
}

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);
  await cleanupLeftover();
  modeRunBaseline = Number((await q<any>('SELECT COALESCE(MAX(id),0) AS n FROM ai_mode_runs'))[0].n);

  // ---------- 0. 定义自检 ----------
  const [wf] = await q<any>(`SELECT id, workflow_key, enabled, current_version_id FROM ai_workflows WHERE workflow_key='channel_holding_v1' AND deleted_at IS NULL`);
  const [ver] = await q<any>('SELECT id, version_no, definition, definition_hash FROM ai_workflow_versions WHERE id = ?', [wf.current_version_id]);
  const def = typeof ver.definition === 'string' ? JSON.parse(ver.definition) : ver.definition;
  const [nodeRows] = await q<any>(`SELECT COUNT(*) AS n FROM ai_workflow_nodes WHERE version_id = ?`, [ver.id]);
  console.log('[0] definition', JSON.stringify({
    workflowId: wf.id, versionId: ver.id, versionNo: ver.version_no, enabled: Number(wf.enabled),
    hash16: String(ver.definition_hash).slice(0, 16),
    nodes: def.nodes.map((n: any) => n.nodeKey),
    batch: def.nodes.find((n: any) => n.nodeType === 'batch'),
    llm: def.nodes.find((n: any) => n.nodeType === 'llm'),
    limits: def.limits, edges: def.edges.length, nodeTableRows: Number(nodeRows.n),
  }));

  // ---------- 准备测试数据：用户 + 渠道商 + 3 只推荐股票 ----------
  const u = await exec(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`,
    [TAG, TAG],
  );
  userId = Number(u.insertId);
  const ch = await exec(
    `INSERT INTO channels (uuid, user_id, name, enabled, created_at, updated_at)
     VALUES (UUID(), ?, ?, 1, NOW(), NOW())`,
    [userId, `${TAG}_channel`],
  );
  channelId = Number(ch.insertId);
  for (const s of CODES) {
    const r = await exec(
      `INSERT INTO channel_stocks (uuid, channel_id, user_id, stock_code, stock_name, buy_range, stop_loss_range, position, created_at, updated_at)
       VALUES (UUID(), ?, ?, ?, ?, '8-9', '7.5', '1成', NOW(), NOW())`,
      [channelId, userId, s.code, s.name],
    );
    stockIds.push(Number(r.insertId));
  }
  console.log('[setup]', JSON.stringify({ userId, channelId, stockIds, switches: await readSwitches() }));

  // ---------- 1. 关态 legacy A ----------
  await resetSideEffects();
  const reviewA = await createReview(userId, `${TAG}_legacy_A`);
  const baseA = await counts();
  const tA = Date.now();
  await reviewService.runChannelHoldingCheckAi(userId, reviewA);
  const checkA = await waitDone(reviewA);
  const afterA = await counts();
  console.log('[1] 关态 legacy A', JSON.stringify({
    status: checkA.status,
    items: checkA.items.length,
    suggests: checkA.items.map((i: any) => i.aiSuggest),
    outcomes: checkA.items.map((i: any) => i.aiOutcome),
    keys: itemKeys(checkA),
    llmCalls: afterA.modeRuns - baseA.modeRuns,
    strategyRows: afterA.strategyRows - baseA.strategyRows,
    maRows: afterA.maRows - baseA.maRows,
    reviewRows: afterA.reviewRows,
    ms: Date.now() - tA,
  }));

  // ---------- 2. legacy 自比（噪声基线） ----------
  await resetSideEffects();
  const reviewB = await createReview(userId, `${TAG}_legacy_B`);
  const baseB = await counts();
  await reviewService.runChannelHoldingCheckAi(userId, reviewB);
  const checkB = await waitDone(reviewB);
  const afterB = await counts();
  console.log('[2] 关态 legacy B(噪声基线)', JSON.stringify({
    status: checkB.status,
    suggests: checkB.items.map((i: any) => i.aiSuggest),
    llmCalls: afterB.modeRuns - baseB.modeRuns,
    strategyRows: afterB.strategyRows - baseB.strategyRows,
    maRows: afterB.maRows - baseB.maRows,
    keysSameAsA: JSON.stringify(itemKeys(checkB)) === JSON.stringify(itemKeys(checkA)),
  }));

  // ---------- 3. 开态工作流 C ----------
  await setSwitches({ total: 'true', users: String(userId), link: 'true' });
  await resetSideEffects();
  const reviewC = await createReview(userId, `${TAG}_wf_C`);
  const baseC = await counts();
  const tC = Date.now();
  await reviewService.runChannelHoldingCheckAi(userId, reviewC);
  const checkC = await waitDone(reviewC);
  const afterC = await counts();
  const [runC] = await q<any>(
    `SELECT id, run_no, status, total_steps, llm_calls, cost_yuan, duration_ms, error_code, error_message
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`channel_holding:${reviewC}`],
  );
  const traces = await q<any>(`SELECT node_key, COUNT(*) AS n FROM ai_workflow_step_runs WHERE run_id = ? GROUP BY node_key ORDER BY node_key`, [runC.id]);
  const iterations = await q<any>(`SELECT COUNT(DISTINCT iteration_no) AS n FROM ai_workflow_step_runs WHERE run_id = ? AND iteration_no IS NOT NULL AND iteration_no >= 0`, [runC.id]);
  console.log('[3] 开态工作流 C', JSON.stringify({
    run: runC,
    traces,
    iterations: Number(iterations[0]?.n ?? 0),
    status: checkC.status,
    items: checkC.items.length,
    suggests: checkC.items.map((i: any) => i.aiSuggest),
    outcomes: checkC.items.map((i: any) => i.aiOutcome),
    keys: itemKeys(checkC),
    keysSameAsA: JSON.stringify(itemKeys(checkC)) === JSON.stringify(itemKeys(checkA)),
    llmCalls: afterC.modeRuns - baseC.modeRuns,
    strategyRows: afterC.strategyRows - baseC.strategyRows,
    maRows: afterC.maRows - baseC.maRows,
    reviewRows: afterC.reviewRows,
    ms: Date.now() - tC,
  }));

  // ---------- 3.1 新旧对照 ----------
  console.log('[3.1] 对照', JSON.stringify({
    legacyA_vs_legacyB: compareChecks(checkA, checkB),
    legacyA_vs_workflowC: compareChecks(checkA, checkC),
    // 老字段保留证据：老字段逐个存在且非 undefined（值可为空串/null）
    oldFields: {
      keys: ['aiSuggest', 'aiReason', 'aiAssessment', 'price', 'changePct', 'dataDate', 'manualDecision', 'manualNote'],
      presentInC: ['aiSuggest', 'aiReason', 'aiAssessment', 'price', 'changePct', 'dataDate', 'manualDecision', 'manualNote']
        .filter((k) => Object.prototype.hasOwnProperty.call(checkC.items[0], k)),
    },
  }));

  // ---------- 4. 配额预检：临时 maxLlmCalls=1（N=3） ----------
  const originalDefinition = JSON.stringify(def);
  const patch = JSON.parse(originalDefinition);
  patch.limits.maxLlmCalls = 1;
  await q('UPDATE ai_workflow_versions SET definition = ? WHERE id = ?', [JSON.stringify(patch), ver.id]);
  try {
    await resetSideEffects();
    const reviewD = await createReview(userId, `${TAG}_quota_D`);
    const baseD = await counts();
    await reviewService.runChannelHoldingCheckAi(userId, reviewD);
    const checkD = await waitDone(reviewD);
    const afterD = await counts();
    const [runD] = await q<any>(
      `SELECT id, status, total_steps, llm_calls, error_code, error_message, fallback_used
       FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
      [`channel_holding:${reviewD}`],
    );
    console.log('[4] 配额预检 D(maxLlmCalls=1)', JSON.stringify({
      run: runD,
      llmCallsDelta: afterD.modeRuns - baseD.modeRuns,
      fallbackToLegacy: (afterD.modeRuns - baseD.modeRuns) > 0,
      status: checkD.status,
      outcomes: checkD.items.map((i: any) => i.aiOutcome),
      reasons: checkD.items.map((i: any) => String(i.aiReason || '').slice(0, 90)),
    }));
  } finally {
    await q('UPDATE ai_workflow_versions SET definition = ? WHERE id = ?', [originalDefinition, ver.id]);
  }

  // ---------- 5. 恢复 48 再跑通 ----------
  await resetSideEffects();
  const reviewE = await createReview(userId, `${TAG}_wf_E`);
  const baseE = await counts();
  await reviewService.runChannelHoldingCheckAi(userId, reviewE);
  const checkE = await waitDone(reviewE);
  const afterE = await counts();
  const [runE] = await q<any>(
    `SELECT id, status, total_steps, llm_calls, cost_yuan, error_code, error_message
     FROM ai_workflow_runs WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`channel_holding:${reviewE}`],
  );
  console.log('[5] 恢复 maxLlmCalls=48 再跑', JSON.stringify({
    run: runE, status: checkE.status, suggests: checkE.items.map((i: any) => i.aiSuggest),
    llmCalls: afterE.modeRuns - baseE.modeRuns,
  }));

  // ---------- 6. 业务幂等：同 review 重跑 ----------
  const before6 = await counts();
  await reviewService.runChannelHoldingCheckAi(userId, reviewC);
  const checkF = await waitDone(reviewC);
  const after6 = await counts();
  console.log('[6] 同 review 二次运行', JSON.stringify({
    reviewRowsBefore: before6.reviewRows,
    reviewRowsAfter: after6.reviewRows,
    strategyDelta: after6.strategyRows - before6.strategyRows,
    maDelta: after6.maRows - before6.maRows,
    status: checkF.status,
    items: checkF.items.length,
    // 二次运行若被幂等短路，run 数不新增；若新增，至少要保证写库行数稳定
    runCount: Number((await q<any>('SELECT COUNT(*) AS n FROM ai_workflow_runs WHERE biz_key = ?', [`channel_holding:${reviewC}`]))[0].n),
  }));

  // ---------- 7. 收尾 ----------
  await setSwitches({ total: 'false', users: '', link: 'false' });
  console.log('[7] 开关复原', JSON.stringify(await readSwitches()));
  await cleanup();
  console.log('[done]');
  await conn.end();
  process.exit(0);
}

async function cleanup() {
  await q(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [userId]);
  await q(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [userId]);
  await q(`DELETE FROM ai_workflow_idempotency WHERE idem_key LIKE 'channel_holding:%'`);
  await q('DELETE FROM ai_workflow_runs WHERE trigger_user_id = ?', [userId]);
  await q('DELETE FROM ai_mode_runs WHERE id > ?', [modeRunBaseline]);
  await q('DELETE FROM review_records WHERE user_id = ?', [userId]);
  await q('DELETE FROM channel_stocks WHERE user_id = ?', [userId]);
  await q('DELETE FROM channels WHERE user_id = ?', [userId]);
  await q(`DELETE FROM stock_strategy_direction WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  await q(`DELETE FROM stock_ma_diff_history WHERE user_id = ? AND stock_code IN (${CODES_IN})`, [userId]);
  await q('DELETE FROM users WHERE id = ?', [userId]);
}

async function cleanupLeftover() {
  const rows = await q<any>(`SELECT id FROM users WHERE username LIKE 'wfch_%'`);
  for (const r of rows) {
    const uid = Number(r.id);
    await q(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [uid]);
    await q(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [uid]);
    await q('DELETE FROM ai_workflow_runs WHERE trigger_user_id = ?', [uid]);
    await q('DELETE FROM review_records WHERE user_id = ?', [uid]);
    await q('DELETE FROM channel_stocks WHERE user_id = ?', [uid]);
    await q('DELETE FROM channels WHERE user_id = ?', [uid]);
    await q('DELETE FROM users WHERE id = ?', [uid]);
  }
  if (rows.length) console.log(`[cleanupLeftover] users=${rows.map((r: any) => r.id).join(',')}`);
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
