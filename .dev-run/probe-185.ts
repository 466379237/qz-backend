/** 探针：确认 185 迁移落地（不提交） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [cfg] = await conn.query<any[]>(
    `SELECT config_key, config_value FROM sys_configs WHERE config_key IN ('ai_workflow_review_stock_enabled') AND deleted_at IS NULL`,
  );
  const [wf] = await conn.query<any[]>(
    `SELECT w.id, w.workflow_key, w.enabled, w.status, w.current_version_id,
            v.version_no, v.definition_hash, v.definition
     FROM ai_workflows w
     LEFT JOIN ai_workflow_versions v ON v.id = w.current_version_id
     WHERE w.workflow_key = 'review_stock_v1'`,
  );
  const [nodes] = await conn.query<any[]>(
    `SELECT node_key, node_type, handler_key, seq, next_node_key FROM ai_workflow_nodes WHERE version_id = ? ORDER BY seq`,
    [wf[0]?.current_version_id ?? 0],
  );
  console.log(JSON.stringify({ cfg, wf: wf.map((w) => ({ ...w, definition: String(w.definition).slice(0, 120) + '...' })), nodes }, null, 2));
  await conn.end();
})().catch((e) => { console.error(e); process.exit(1); });
