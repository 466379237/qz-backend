/** 最终基线：六条链路 hash/version/enabled + 184 落地行 + 12 条只读工具 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const keys = [
    'stock_eval_v1',
    'investment_event_v1',
    'hotspot_weekly_review_v1',
    'hotspot_query_v1',
    'watchlist_purchase_v1',
    'channel_holding_v1',
    'review_overview_v1',
  ];
  const [rows]: any = await c.query(
    `SELECT w.workflow_key, w.enabled, v.id AS version_id, v.version_no, v.status, v.definition_hash,
            (SELECT COUNT(*) FROM ai_workflow_nodes n WHERE n.version_id = v.id) AS node_count
     FROM ai_workflows w
     LEFT JOIN ai_workflow_versions v ON v.workflow_id = w.id AND v.status = 'PUBLISHED' AND v.deleted_at IS NULL
     WHERE w.workflow_key IN (?) AND w.deleted_at IS NULL
     ORDER BY w.workflow_key`,
    [keys],
  );
  console.log('[链路]', JSON.stringify(rows, null, 2));

  const [tools]: any = await c.query(
    `SELECT COUNT(*) total, SUM(read_only = 1) read_only_cnt, SUM(read_only <> 1) write_cnt FROM ai_tools`,
  );
  console.log('[ai_tools]', JSON.stringify(tools[0]));

  const [cfg]: any = await c.query(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_review_overview_enabled',
       'ai_workflow_stock_eval_v1_enabled','ai_workflow_investment_event_enabled','ai_workflow_weekly_review_enabled',
       'ai_workflow_hotspot_query_enabled','ai_workflow_watchlist_purchase_enabled','ai_workflow_channel_holding_enabled')
     ORDER BY config_key`,
  );
  console.log('[灰度配置]', JSON.stringify(cfg));

  const [counts]: any = await c.query(
    `SELECT
       (SELECT COUNT(*) FROM ai_workflow_runs) runs,
       (SELECT COUNT(*) FROM ai_workflow_step_runs) steps,
       (SELECT COUNT(*) FROM ai_mode_runs) mode_runs,
       (SELECT COUNT(*) FROM users) users,
       (SELECT COUNT(*) FROM review_records) reviews,
       (SELECT COUNT(*) FROM ai_workflows WHERE workflow_key LIKE 'm3%' OR workflow_key LIKE 'e1smoke%' OR workflow_key LIKE 'e2smoke%') temp_wf,
       (SELECT COUNT(*) FROM users WHERE username LIKE 'm3%') temp_users`,
  );
  console.log('[计数]', JSON.stringify(counts[0]));

  await c.end();
  process.exit(0);
})();
