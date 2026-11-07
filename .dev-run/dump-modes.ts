import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
function rows(raw: any): any[] { return Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : (Array.isArray(raw) ? raw : []); }
async function main() {
  await initDatabase();
  for (const r of rows(await getDb().execute(sql`select id, mode_name, run_mode, enabled from ai_modes order by id`))) {
    console.log(`  mode#${r.id} ${r.mode_name} run_mode=${r.run_mode} enabled=${r.enabled}`);
  }
  try { await getDb().$client.end(); } catch { /* ignore */ }
  process.exit(0);
}
main().catch(async (e) => { console.error(e); process.exit(1); });
