import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';

function rows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}

async function main() {
  await initDatabase();
  const db = getDb();
  console.log('--- 灰度/执行配置 ---');
  for (const r of rows(await db.execute(sql`
    select config_key, config_value, enabled from sys_configs
    where config_key like 'ai_workflow%' and deleted_at is null
    order by config_key
  `))) console.log(`  ${r.config_key} = ${JSON.stringify(r.config_value)} enabled=${r.enabled}`);

  console.log('--- 链路状态 ---');
  for (const r of rows(await db.execute(sql`
    select workflow_key, enabled, status from ai_workflows order by workflow_key
  `))) console.log(`  ${r.workflow_key} enabled=${r.enabled} status=${r.status}`);

  console.log('--- 审计表行数 ---');
  console.log(rows(await db.execute(sql`select count(*) as c from ai_workflow_audit_logs`))[0]);

  try { await db.$client.end(); } catch { /* ignore */ }
  process.exit(0);
}
main().catch(async (e) => { console.error(e); try { await getDb().$client.end(); } catch { /* ignore */ } process.exit(1); });
