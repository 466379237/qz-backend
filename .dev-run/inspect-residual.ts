/**
 * 只读巡检：查找本轮验收留下的测试用户/数据，供最终基线清理确认。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

async function main() {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const q = async (sql: string, p: any[] = []) => {
    const [rows] = await conn.query(sql, p as any);
    return rows as any[];
  };
  const users = await q(
    `SELECT id, username, created_at FROM users WHERE username LIKE 'wf%' OR username LIKE 'wfe%' ORDER BY id DESC LIMIT 30`,
  );
  console.log('测试用户:', JSON.stringify(users));
  if (users.length) {
    const ids = users.map((u) => u.id);
    console.log('其 review_records:', JSON.stringify(await q(
      `SELECT COUNT(*) AS n FROM review_records WHERE user_id IN (${ids.map(() => '?').join(',')})`, ids)));
    console.log('其 ai_workflow_runs:', JSON.stringify(await q(
      `SELECT COUNT(*) AS n FROM ai_workflow_runs WHERE trigger_user_id IN (${ids.map(() => '?').join(',')})`, ids)));
    console.log('其 channels:', JSON.stringify(await q(
      `SELECT COUNT(*) AS n FROM channels WHERE user_id IN (${ids.map(() => '?').join(',')})`, ids)));
  }
  const sw = await q(`SELECT config_key, config_value FROM sys_configs WHERE config_key LIKE 'ai_workflow%' ORDER BY config_key`);
  console.log('ai_workflow 配置:', JSON.stringify(sw));
  const tools = await q(`SELECT COUNT(*) AS total, SUM(read_only=1) AS readonly_ok, SUM(risk_level<>'READ') AS non_read FROM ai_tools`);
  console.log('ai_tools:', JSON.stringify(tools));
  const wfs = await q(
    `SELECT w.workflow_key, w.enabled, w.status, w.current_version_id, v.version_no, LEFT(v.definition_hash,16) AS hash16
     FROM ai_workflows w LEFT JOIN ai_workflow_versions v ON v.id = w.current_version_id
     WHERE w.deleted_at IS NULL ORDER BY w.workflow_key`,
  );
  console.log('工作流基线:', JSON.stringify(wfs, null, 0));
  await conn.end();
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
