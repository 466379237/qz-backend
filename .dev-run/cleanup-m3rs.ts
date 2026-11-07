/** 清理 m3rs_* 残留（不提交） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [users] = await conn.query<any[]>(`SELECT id FROM users WHERE username LIKE 'm3rs\\_%'`);
  const ids = users.map((u) => Number(u.id));
  console.log('users', ids);
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    const [revs] = await conn.query<any[]>(`SELECT id FROM review_records WHERE user_id IN (${ph})`, ids);
    const rids = revs.map((r) => Number(r.id));
    if (rids.length) {
      const ph2 = rids.map(() => '?').join(',');
      await conn.query(`DELETE FROM review_holdings WHERE review_id IN (${ph2})`, rids);
      await conn.query(`DELETE FROM review_records WHERE id IN (${ph2})`, rids);
    }
    const [runs] = await conn.query<any[]>(`SELECT id FROM ai_workflow_runs WHERE trigger_user_id IN (${ph})`, ids);
    const runIds = runs.map((r) => Number(r.id));
    if (runIds.length) {
      const ph3 = runIds.map(() => '?').join(',');
      await conn.query(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (${ph3})`, runIds);
      await conn.query(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (${ph3})`, runIds);
      await conn.query(`DELETE FROM ai_workflow_runs WHERE id IN (${ph3})`, runIds);
    }
    await conn.query(`DELETE FROM users WHERE id IN (${ph})`, ids);
  }
  await conn.end();
  console.log('done');
})().catch((e) => { console.error(e); process.exit(1); });
