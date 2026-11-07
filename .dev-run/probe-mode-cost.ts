/** 历史 ai_mode_runs 成本分布：给 maxCostYuan 定档提供实测依据 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT mode_id, COUNT(*) cnt,
            ROUND(AVG(cost_yuan),6) avg_cost,
            ROUND(MAX(cost_yuan),6) max_cost,
            ROUND(AVG(prompt_tokens),0) avg_prompt,
            ROUND(AVG(completion_tokens),0) avg_completion
     FROM ai_mode_runs
     GROUP BY mode_id ORDER BY mode_id`,
  );
  for (const r of rows) console.log(JSON.stringify(r));
  const [recent]: any = await c.query(
    `SELECT id, mode_id, status, cost_yuan, prompt_tokens, completion_tokens,
            CHAR_LENGTH(request_log) req_len, CHAR_LENGTH(response_log) res_len, created_at
     FROM ai_mode_runs ORDER BY id DESC LIMIT 15`,
  );
  console.log('--- recent ---');
  for (const r of recent) console.log(JSON.stringify(r));
  await c.end();
  process.exit(0);
})();
