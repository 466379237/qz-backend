import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [r]: any = await c.query('SHOW COLUMNS FROM review_records');
  console.log(r.map((x: any) => `${x.Field}|${x.Type}|${x.Null}|${x.Default}`).join('\n'));
  await c.end();
  process.exit(0);
})();
