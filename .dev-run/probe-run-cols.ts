import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  for (const t of ['ai_workflow_runs', 'ai_workflow_step_runs']) {
    const [r]: any = await c.query(`SHOW COLUMNS FROM ${t}`);
    console.log(t, '=>', r.map((x: any) => x.Field).join(','));
  }
  await c.end();
  process.exit(0);
})();
