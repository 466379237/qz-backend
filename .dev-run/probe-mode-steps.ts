/** 各模式历史 runs 的 request_log.steps 长度分布（用于实测每 run 真实调用次数） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT mode_id, COUNT(*) runs,
            MIN(JSON_LENGTH(CAST(request_log AS JSON), '$.steps')) min_steps,
            MAX(JSON_LENGTH(CAST(request_log AS JSON), '$.steps')) max_steps,
            ROUND(AVG(JSON_LENGTH(CAST(request_log AS JSON), '$.steps')),2) avg_steps,
            MIN(created_at) first_at, MAX(created_at) last_at
     FROM ai_mode_runs
     GROUP BY mode_id ORDER BY mode_id`,
  );
  for (const r of rows) console.log(JSON.stringify(r));
  await c.end();
  process.exit(0);
})();
