import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [r]: any = await c.query('SHOW COLUMNS FROM ai_mode_runs');
  console.log('ai_mode_runs:', r.map((x: any) => x.Field).join(','));
  const [r2]: any = await c.query('SHOW COLUMNS FROM ai_workflow_runs');
  console.log('ai_workflow_runs:', r2.map((x: any) => x.Field).join(','));
  const [u]: any = await c.query(`SELECT id, username FROM users WHERE username LIKE 'm3gap_%'`);
  console.log('leftover users:', JSON.stringify(u));
  const [w]: any = await c.query(`SELECT id, workflow_key FROM ai_workflows WHERE workflow_key LIKE 'm3gap_%'`);
  console.log('leftover workflows:', JSON.stringify(w));
  const [rr]: any = await c.query(`SELECT id, user_id FROM review_records WHERE user_id IN (${u.map((x: any) => x.id).join(',') || 0})`);
  console.log('leftover reviews:', JSON.stringify(rr));
  await c.end();
  process.exit(0);
})();
