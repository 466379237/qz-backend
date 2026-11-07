/** 探针：8 条链路 limits 现值（不提交） */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [rows] = await conn.query<any[]>(
    `SELECT w.workflow_key, w.id, w.enabled, v.version_no, v.definition_hash, v.definition
     FROM ai_workflows w JOIN ai_workflow_versions v ON v.id = w.current_version_id
     WHERE w.deleted_at IS NULL ORDER BY w.id`,
  );
  for (const r of rows) {
    const def = typeof r.definition === 'string' ? JSON.parse(r.definition) : r.definition;
    const llmNodes = (def.nodes || []).filter((n: any) => n.nodeType === 'llm').length;
    console.log(JSON.stringify({
      key: r.workflow_key,
      id: Number(r.id),
      enabled: r.enabled,
      version: r.version_no,
      hash: String(r.definition_hash).slice(0, 10),
      limits: def.limits,
      llmNodes,
    }));
  }
  await conn.end();
})().catch((e) => { console.error(e); process.exit(1); });
