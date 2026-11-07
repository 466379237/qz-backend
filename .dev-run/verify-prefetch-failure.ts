/** 临时验收：单只前置取数失败不终止整批（工作流路径 onItemError=continue 同语义） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';
import { stockEvalService } from '../src/modules/data-analysis/providers/business/stockEval.provider.js';

const TAG = `wfwp_bad_${Date.now()}`;
const CODES = [
  { code: '601398', name: '工商银行' },
  { code: 'BAD000', name: '取数失败注入' },
];

async function main() {
  await initDatabase();
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const q = async <T = any>(sql: string, p: any[] = []): Promise<T[]> => (await conn.query(sql, p))[0] as T[];

  const u = (await conn.query(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`, [TAG, TAG]))[0] as any;
  const userId = Number(u.insertId);
  const wlIds: number[] = [];
  for (const s of CODES) {
    const r = (await conn.query(
      `INSERT INTO watchlist (uuid, user_id, stock_code, stock_name, source, status, watch_score, watch_level, created_at, updated_at)
       VALUES (UUID(), ?, ?, ?, 'MANUAL', 'WATCHING', 0, 'NORMAL', NOW(), NOW())`, [userId, s.code, s.name]))[0] as any;
    wlIds.push(Number(r.insertId));
  }
  const rv = (await conn.query(
    `INSERT INTO review_records (uuid, user_id, review_time, title, status, created_at, updated_at)
     VALUES (UUID(), ?, NOW(), ?, 'PERSONAL_REVIEWED', NOW(), NOW())`, [userId, `${TAG}_review`]))[0] as any;
  const reviewId = Number(rv.insertId);

  const orig = stockEvalService.prepareWatchlistPurchaseWorkflowItem.bind(stockEvalService);
  (stockEvalService as any).prepareWatchlistPurchaseWorkflowItem = async (code: string, uid: number, mode: any) => {
    if (code === 'BAD000') throw new Error('取数失败注入');
    return orig(code, uid, mode);
  };

  await conn.query(`UPDATE sys_configs SET config_value='true' WHERE config_key='ai_workflow_enabled'`);
  await conn.query(`UPDATE sys_configs SET config_value=? WHERE config_key='ai_workflow_rollout_user_ids'`, [String(userId)]);
  await conn.query(`UPDATE sys_configs SET config_value='true' WHERE config_key='ai_workflow_watchlist_purchase_enabled'`);

  const maxRun = Number((await q('SELECT COALESCE(MAX(id),0) AS n FROM ai_mode_runs'))[0].n);
  await reviewService.runWatchlistPurchaseCheckAi(userId, reviewId);
  let check: any = null;
  for (let i = 0; i < 200; i++) {
    const row = (await q('SELECT watchlist_purchase_check AS c FROM review_records WHERE id=?', [reviewId]))[0] as any;
    check = typeof row?.c === 'string' ? JSON.parse(row.c) : row?.c;
    if (check?.status === 'CONFIRMED') break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  const [run] = await q(`SELECT id,status,total_steps,llm_calls,cost_yuan FROM ai_workflow_runs WHERE biz_key=? ORDER BY id DESC LIMIT 1`, [`watchlist_purchase:${reviewId}`]);
  const [calls] = await q('SELECT COUNT(*) AS n FROM ai_mode_runs WHERE id > ?', [maxRun]);
  console.log(JSON.stringify({
    run,
    llmCalls: Number(calls.n),
    status: check?.status,
    items: (check?.items || []).map((i: any) => ({ code: i.stockCode, suggest: i.aiSuggest, reason: String(i.aiReason || '').slice(0, 60) })),
  }));

  await conn.query(`UPDATE sys_configs SET config_value='false' WHERE config_key='ai_workflow_enabled'`);
  await conn.query(`UPDATE sys_configs SET config_value='' WHERE config_key='ai_workflow_rollout_user_ids'`);
  await conn.query(`UPDATE sys_configs SET config_value='false' WHERE config_key='ai_workflow_watchlist_purchase_enabled'`);
  await q(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id=?)`, [userId]);
  await q(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id=?)`, [userId]);
  await q(`DELETE FROM ai_workflow_idempotency WHERE idem_key LIKE 'watchlist_purchase:%'`);
  await q('DELETE FROM ai_workflow_runs WHERE trigger_user_id=?', [userId]);
  await q('DELETE FROM ai_mode_runs WHERE id > ?', [maxRun]);
  await q('DELETE FROM review_records WHERE user_id=?', [userId]);
  await q('DELETE FROM watchlist WHERE user_id=?', [userId]);
  await q('DELETE FROM users WHERE id=?', [userId]);
  await conn.end();
  process.exit(0);
}

main().catch(async (e) => {
  console.error('FAILED', e);
  process.exit(1);
});
