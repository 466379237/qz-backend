import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [r]: any = await c.query(
    `SELECT id, mode_id, status, created_at, LEFT(input_content, 80) AS head FROM ai_mode_runs WHERE id > 8232 ORDER BY id`,
  );
  console.log(JSON.stringify(r, null, 2));
  await c.end();
  process.exit(0);
})();
