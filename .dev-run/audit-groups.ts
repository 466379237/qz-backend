import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows] = await c.query("select target_key, action, count(*) n, max(created_at) last from ai_workflow_audit_logs group by target_key, action order by last desc") as any;
  console.log(JSON.stringify(rows, null, 0));
  await c.end();
})();
