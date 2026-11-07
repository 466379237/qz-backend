/** 模式 4（复盘 STOCK）真实调用次数分布：为「配额 5 是否留余量」提供依据 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(request_log,'$.steps')),1)) calls, COUNT(*) n
       FROM ai_mode_runs
      WHERE mode_id = 4 AND status IN ('success','SUCCESS')
      GROUP BY calls ORDER BY calls`,
  );
  for (const r of rows) console.log(`calls=${r.calls} n=${r.n}`);
  await c.end();
  process.exit(0);
})();
