import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [w] = await c.query(
    "select workflow_key, enabled, status from ai_workflows where workflow_key in ('stock_eval_v1','investment_event_v1','scheduled_ai_watch_v1','hotspot_weekly_review_v1','hotspot_query_v1','watchlist_purchase_v1','channel_holding_v1','review_overview_v1','review_stock_v1') order by workflow_key",
  ) as any;
  console.log('chains', JSON.stringify(w));
  const [t] = await c.query('select count(*) n, sum(read_only = 1) ro, sum(risk_level = \'READ\') rl from ai_tools') as any;
  console.log('tools', JSON.stringify(t));
  const [cnt] = await c.query("select count(*) n from ai_workflows where deleted_at is null") as any;
  console.log('workflows', JSON.stringify(cnt));
  const [cfg] = await c.query(
    "select config_key, config_value from sys_configs where config_key in ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_review_overview_enabled','ai_workflow_daily_max_llm_calls','ai_workflow_daily_max_cost_yuan') order by config_key",
  ) as any;
  console.log('configs', JSON.stringify(cfg));
  const [audit] = await c.query('select count(*) n from ai_workflow_audit_logs') as any;
  console.log('auditRows', JSON.stringify(audit));
  await c.end();
})();
