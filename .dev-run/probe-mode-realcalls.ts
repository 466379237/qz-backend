/** 各模式真实底层调用数实测（request_log.steps 长度）：按模式统计 avg/max/样本量 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT m.id, m.mode_name, m.run_mode,
            COUNT(r.id) samples,
            ROUND(AVG(GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(r.request_log,'$.steps')),1))),2) avg_calls,
            MAX(GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(r.request_log,'$.steps')),1))) max_calls,
            MIN(GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(r.request_log,'$.steps')),1))) min_calls
       FROM ai_modes m
       JOIN ai_mode_runs r ON r.mode_id = m.id AND r.status IN ('success','SUCCESS')
      WHERE m.deleted_at IS NULL
      GROUP BY m.id, m.mode_name, m.run_mode
      ORDER BY m.id`,
  );
  for (const r of rows) console.log(JSON.stringify(r));
  await c.end();
  process.exit(0);
})();
