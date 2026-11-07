/**
 * 配额复核：从历史 run 里取「真实底层调用数」（不估算）
 * 口径：llm step 的 output_json.aiModeRunId → ai_mode_runs.request_log.steps 的长度；
 *       多角色一次节点调用 = 角色数+1 次真实模型调用，steps 里就是这些条目。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

const KEYS = [
  'stock_eval_v1',
  'investment_event_v1',
  'scheduled_ai_watch_v1',
  'hotspot_weekly_review_v1',
  'hotspot_query_v1',
  'watchlist_purchase_v1',
  'channel_holding_v1',
  'review_overview_v1',
  'review_stock_v1',
];

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [runs]: any = await c.query(
    `SELECT r.id, w.workflow_key, r.status, r.llm_calls, r.total_steps, r.cost_yuan, r.started_at,
            (SELECT COUNT(*) FROM ai_workflow_step_runs s WHERE s.run_id = r.id AND s.node_type = 'llm') llm_steps,
            (SELECT COALESCE(SUM(GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(mr.request_log,'$.steps')),1))),0)
               FROM ai_workflow_step_runs s
               JOIN ai_mode_runs mr
                 ON mr.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(s.output_json,'$.aiModeRunId')) AS UNSIGNED)
              WHERE s.run_id = r.id AND s.node_type = 'llm') real_calls
       FROM ai_workflow_runs r
       JOIN ai_workflows w ON w.id = r.workflow_id
      WHERE w.workflow_key IN (?)
      ORDER BY r.id`,
    [KEYS],
  );
  console.log('run_id | key | status | llm_calls(节点数) | real_calls(真实) | cost | started');
  for (const r of runs) {
    console.log(`${r.id} | ${r.workflow_key} | ${r.status} | ${r.llm_calls} | ${r.real_calls} | ${r.cost_yuan} | ${r.started_at?.toISOString?.() ?? r.started_at}`);
  }
  const [agg]: any = await c.query(
    `SELECT t.workflow_key, COUNT(*) runs, MIN(t.real_calls) min_calls, MAX(t.real_calls) max_calls,
            ROUND(AVG(t.real_calls),2) avg_calls, MAX(t.cost_yuan) max_cost
       FROM (SELECT r.id, w.workflow_key, r.cost_yuan,
                    (SELECT COALESCE(SUM(GREATEST(1, COALESCE(JSON_LENGTH(JSON_EXTRACT(mr.request_log,'$.steps')),1))),0)
                       FROM ai_workflow_step_runs s JOIN ai_mode_runs mr
                         ON mr.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(s.output_json,'$.aiModeRunId')) AS UNSIGNED)
                      WHERE s.run_id = r.id AND s.node_type = 'llm') real_calls
               FROM ai_workflow_runs r JOIN ai_workflows w ON w.id = r.workflow_id
              WHERE w.workflow_key IN (?)) t
      GROUP BY t.workflow_key ORDER BY t.workflow_key`,
    [KEYS],
  );
  console.log('\n===== 汇总 =====');
  for (const a of agg) console.log(JSON.stringify(a));
  await c.end();
  process.exit(0);
})();
