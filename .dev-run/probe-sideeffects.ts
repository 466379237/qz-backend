import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  for (const t of ['stock_strategy_direction', 'stock_ma_diff_history']) {
    const [r]: any = await c.query(`SELECT COUNT(*) n FROM ${t} WHERE user_id IN (182,183)`);
    console.log(t, 'user 182/183 rows =', r[0].n);
  }
  await c.end();
  process.exit(0);
})();
