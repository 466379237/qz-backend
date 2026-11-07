/**
 * 链路节点结构取数（不提交，只读）：用于推导「开启后理论日消耗」
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';

function normalizeRows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}

async function main() {
  await initDatabase();
  const rows = normalizeRows(await getDb().execute(sql`
    select w.workflow_key, n.node_key, n.node_type, n.node_name, n.config
    from ai_workflows w
    join ai_workflow_versions v on v.id = w.current_version_id
    join ai_workflow_nodes n on n.version_id = v.id
    order by w.workflow_key, n.seq
  `));
  let key = '';
  for (const r of rows) {
    if (r.workflow_key !== key) {
      key = r.workflow_key;
      console.log(`\n### ${key}`);
    }
    let cfg: any = r.config ?? {};
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch { cfg = {}; } }
    const brief = JSON.stringify(cfg).slice(0, 160);
    console.log(`  ${r.node_type}  ${r.node_key}  ${r.node_name}  ${brief}`);
  }
  try { await getDb().$client.end(); } catch { /* ignore */ }
  process.exit(0);
}

main().catch(async (e) => {
  console.error(e);
  try { await getDb().$client.end(); } catch { /* ignore */ }
  process.exit(1);
});
