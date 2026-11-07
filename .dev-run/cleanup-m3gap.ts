/**
 * 清理 m3gap 验证残留（缺口 A/B 验证用，不提交）
 * ai_workflow_runs 实际列是 trigger_user_id（无 user_id）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [u]: any = await c.query(`SELECT id FROM users WHERE username LIKE 'm3gap_%'`);
  const userIds: number[] = u.map((x: any) => Number(x.id));
  console.log('leftover users', userIds);

  const ph = userIds.map(() => '?').join(',');
  const [runs]: any = await c.query(
    `SELECT id FROM ai_workflow_runs WHERE ${userIds.length ? `trigger_user_id IN (${ph}) OR ` : ''}biz_key LIKE 'm3gap_%'`,
    userIds,
  );
  const runIds = runs.map((r: any) => Number(r.id));
  if (runIds.length) {
    const rp = runIds.map(() => '?').join(',');
    await c.query(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (${rp})`, runIds);
    await c.query(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (${rp})`, runIds);
    await c.query(`DELETE FROM ai_workflow_runs WHERE id IN (${rp})`, runIds);
  }
  console.log('deleted runs', runIds);

  // 失败轮遗留的 ai_mode_runs（8403/8404 均为 600519 关注股检查；按“单只股票测评”前缀识别，避免误删真实数据）
  const [mr]: any = await c.query(
    `SELECT id FROM ai_mode_runs WHERE id >= 8403 AND input_content LIKE '%【单只股票测评】%'`,
  );
  if (mr.length) {
    await c.query(`DELETE FROM ai_mode_runs WHERE id IN (${mr.map(() => '?').join(',')})`, mr.map((x: any) => Number(x.id)));
  }
  console.log('deleted ai_mode_runs', mr.map((x: any) => x.id));

  if (userIds.length) {
    await c.query(`DELETE FROM watchlist WHERE user_id IN (${ph})`, userIds);
    await c.query(`DELETE FROM review_records WHERE user_id IN (${ph})`, userIds);
    await c.query(`DELETE FROM users WHERE id IN (${ph})`, userIds);
  }

  const [wfs]: any = await c.query(`SELECT id FROM ai_workflows WHERE workflow_key LIKE 'm3gap_%'`);
  for (const wf of wfs) {
    await c.query(`DELETE FROM ai_workflow_nodes WHERE version_id IN (SELECT id FROM ai_workflow_versions WHERE workflow_id = ?)`, [wf.id]);
    await c.query(`DELETE FROM ai_workflow_versions WHERE workflow_id = ?`, [wf.id]);
    await c.query(`DELETE FROM ai_workflows WHERE id = ?`, [wf.id]);
  }
  console.log('cleaned workflows', wfs.length);

  const [left]: any = await c.query(`SELECT COUNT(*) n FROM users WHERE username LIKE 'm3gap_%'`);
  const [leftWf]: any = await c.query(`SELECT COUNT(*) n FROM ai_workflows WHERE workflow_key LIKE 'm3gap_%'`);
  console.log('residue users', left[0].n, 'workflows', leftWf[0].n);
  await c.end();
  process.exit(0);
})();
