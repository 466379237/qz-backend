/** 把灰度三键恢复为默认关（缺口B验证遗留的 true/184 清理） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const set = async (key: string, value: string) => {
    await c.query(
      `INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, enabled, created_at, updated_at)
       VALUES (UUID(), ?, ?, ?, 'ai_workflow', 1, NOW(), NOW())
       ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), deleted_at = NULL, enabled = 1`,
      [key, value, key],
    );
  };
  await set('ai_workflow_enabled', 'false');
  await set('ai_workflow_rollout_user_ids', '');
  await set('ai_workflow_watchlist_purchase_enabled', 'false');
  const [r]: any = await c.query(
    `SELECT config_key, config_value FROM sys_configs WHERE config_key IN
     ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_watchlist_purchase_enabled','ai_workflow_max_llm_calls','ai_workflow_review_overview_enabled','ai_workflow_max_steps','ai_workflow_max_cost_yuan','ai_workflow_node_timeout_ms','ai_workflow_fallback_policy')
     ORDER BY config_key`,
  );
  console.log(JSON.stringify(r, null, 2));
  await c.end();
  process.exit(0);
})();
