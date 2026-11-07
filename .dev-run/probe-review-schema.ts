/** 现有 batch 链路 limits 参考 + 复盘逐股输入所需的表结构检查 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows]: any = await c.query(
    `SELECT w.workflow_key, v.version_no, v.definition FROM ai_workflows w
     JOIN ai_workflow_versions v ON v.id = w.current_version_id
     WHERE w.workflow_key IN ('hotspot_query_v1','watchlist_purchase_v1','channel_holding_v1')`,
  );
  for (const r of rows) {
    const def = typeof r.definition === 'string' ? JSON.parse(r.definition) : r.definition;
    console.log(r.workflow_key, JSON.stringify(def.limits || {}), 'nodes=', def.nodes.length);
    for (const n of def.nodes) {
      if (n.nodeType === 'batch') console.log('  batch', n.nodeKey, JSON.stringify(n.config), 'outputs=', n.outputs);
    }
  }
  const [cols]: any = await c.query(
    `SELECT table_name, column_name, column_type FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name IN ('review_holdings','review_records','stock_ma_diff_history','stock_strategy_directions')
     ORDER BY table_name, ordinal_position`,
  );
  console.log('--- columns ---');
  for (const r of cols) console.log(JSON.stringify(r));
  await c.end();
  process.exit(0);
})();
