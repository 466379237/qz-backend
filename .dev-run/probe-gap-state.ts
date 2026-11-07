import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT id, user_id,
            JSON_EXTRACT(watchlist_purchase_check, '$.status') AS check_status,
            RIGHT(CAST(watchlist_purchase_check AS CHAR), 300) AS tail
     FROM review_records WHERE watchlist_purchase_check IS NOT NULL ORDER BY id DESC LIMIT 3`,
  );
  console.log(JSON.stringify(rows, null, 2));
  const [runs]: any = await c.query(
    `SELECT id, workflow_id, version_id, biz_key, trigger_user_id, status, llm_calls, total_steps, error_code, error_message, fallback_used
     FROM ai_workflow_runs ORDER BY id DESC LIMIT 6`,
  );
  console.log('RUNS', JSON.stringify(runs, null, 2));
  await c.end();
  process.exit(0);
})();
