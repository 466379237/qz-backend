import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : (Array.isArray(raw) ? raw : []); }
async function main() {
  await initDatabase();
  const db = getDb();
  console.log('--- 日级配额 ---');
  for (const r of rows(await db.execute(sql`
    select config_key, config_value, enabled from sys_configs
    where config_key in ('ai_workflow_daily_max_llm_calls','ai_workflow_daily_max_cost_yuan')
  `))) console.log(`  ${r.config_key} = ${JSON.stringify(r.config_value)} enabled=${r.enabled}`);

  console.log('--- 总开关与链路 ---');
  for (const r of rows(await db.execute(sql`
    select config_key, config_value from sys_configs
    where config_key = 'ai_workflow_enabled'
  `))) console.log(`  ${r.config_key} = ${r.config_value}`);
  for (const r of rows(await db.execute(sql`select workflow_key, enabled, status from ai_workflows order by workflow_key`))) {
    console.log(`  ${r.workflow_key} enabled=${r.enabled} status=${r.status}`);
  }

  console.log('--- 周计划模板 ---');
  for (const r of rows(await db.execute(sql`select type, content from plan_templates order by sort`))) {
    console.log(`  ${r.type}: ${JSON.stringify(r.content)}`);
  }
  console.log('--- 残留占位符 ---');
  console.log(rows(await db.execute(sql`select count(*) as c from plan_templates where content like '%{targetPrice}%'`))[0]);

  try { await db.$client.end(); } catch { /* ignore */ }
  process.exit(0);
}
main().catch(async (e) => { console.error(e); try { await getDb().$client.end(); } catch { /* ignore */ } process.exit(1); });
