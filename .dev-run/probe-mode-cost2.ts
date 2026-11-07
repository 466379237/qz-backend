/** 各模式单次 run 成本分布（maxCostYuan 建议值依据） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT mode_id, COUNT(*) runs,
            ROUND(AVG(cost_yuan),6) avg_cost, ROUND(MAX(cost_yuan),6) max_cost,
            ROUND(AVG(prompt_tokens),0) avg_prompt, ROUND(AVG(completion_tokens),0) avg_completion
     FROM ai_mode_runs GROUP BY mode_id ORDER BY mode_id`,
  );
  for (const r of rows) console.log(JSON.stringify(r));
  await c.end();
  process.exit(0);
})();
