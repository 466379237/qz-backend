/** 复盘/测评相关模式配置现值 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT config_key, config_value, enabled FROM sys_configs
     WHERE config_key IN ('stock_ai_mode_id','review_ai_mode_id','etf_ai_mode_id','cb_ai_mode_id',
                          'stock_eval_ai_mode_id','review_ai_model_id','stock_eval_ai_model_id',
                          'ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_max_llm_calls',
                          'ai_workflow_max_cost_yuan','ai_workflow_review_overview_enabled',
                          'ai_workflow_review_stock_enabled')
       AND deleted_at IS NULL ORDER BY config_key`,
  );
  for (const r of rows) console.log(JSON.stringify(r));
  await c.end();
  process.exit(0);
})();
