/** 临时：最终基线快照 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [wf] = await c.query<any>(
    `SELECT w.workflow_key, w.enabled, v.version_no, LEFT(v.definition_hash, 16) AS hash16
     FROM ai_workflows w JOIN ai_workflow_versions v ON v.id = w.current_version_id
     WHERE w.deleted_at IS NULL AND w.workflow_key IN ('stock_eval_v1','investment_event_v1','hotspot_weekly_review_v1','hotspot_query_v1','watchlist_purchase_v1')
     ORDER BY w.workflow_key`,
  );
  console.log('workflows=' + JSON.stringify(wf));
  const [cfg] = await c.query<any>(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_watchlist_purchase_enabled')
     ORDER BY config_key`,
  );
  console.log('switches=' + JSON.stringify(cfg));
  const [tools] = await c.query<any>("SELECT COUNT(*) AS n, SUM(CASE WHEN read_only = 1 THEN 1 ELSE 0 END) AS ro FROM ai_tools");
  console.log('ai_tools=' + JSON.stringify(tools));
  const [left] = await c.query<any>("SELECT COUNT(*) AS n FROM users WHERE username LIKE 'wfwp_%'");
  const [runs] = await c.query<any>("SELECT COUNT(*) AS n FROM ai_workflow_runs WHERE biz_key LIKE 'watchlist_purchase:%'");
  console.log('leftover=' + JSON.stringify({ users: left[0].n, runs: runs[0].n }));
  await c.end();
  process.exit(0);
})();
