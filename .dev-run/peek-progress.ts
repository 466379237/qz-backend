/** 临时：查看在跑的测试进度 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [u] = await c.query<any>("SELECT id, username FROM users WHERE username LIKE 'wfwp_%'");
  for (const x of u) {
    const [r] = await c.query<any>(
      "SELECT id, title, JSON_UNQUOTE(JSON_EXTRACT(watchlist_purchase_check, '$.status')) AS s, JSON_LENGTH(JSON_EXTRACT(watchlist_purchase_check, '$.items')) AS n FROM review_records WHERE user_id = ? ORDER BY id",
      [x.id],
    );
    console.log(String(x.id), JSON.stringify(r));
  }
  const [runs] = await c.query<any>(
    "SELECT id, status, total_steps, llm_calls, error_code, error_message FROM ai_workflow_runs WHERE biz_key LIKE 'watchlist_purchase:%' ORDER BY id",
  );
  console.log('runs=' + JSON.stringify(runs));
  await c.end();
})();
