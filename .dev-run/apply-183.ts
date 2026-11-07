/** 临时：按 migrate.ts 的口径执行 183 迁移（两遍，验证幂等与不变量），不入库 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

function parseSqlFile(filePath: string): string[] {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);
}

const KEY = 'channel_holding_v1';

const SNAPSHOT_SQL = `
  SELECT w.workflow_key, w.id AS workflow_id, w.enabled, w.current_version_id,
         v.version_no, v.definition_hash
  FROM ai_workflows w
  LEFT JOIN ai_workflow_versions v ON v.id = w.current_version_id
  WHERE w.workflow_key IN ('stock_eval_v1','investment_event_v1','hotspot_weekly_review_v1','hotspot_query_v1','watchlist_purchase_v1','channel_holding_v1')
  ORDER BY w.workflow_key`;

async function main() {
  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const statements = parseSqlFile(join(process.cwd(), 'migrations', '183SeedChannelHoldingWorkflow.sql'));
  for (let round = 1; round <= 2; round++) {
    let skipped = 0;
    let executed = 0;
    for (const stmt of statements) {
      try {
        await conn.execute(stmt);
        executed += 1;
      } catch (e: any) {
        if (e?.errno === 1060 || e?.errno === 1061) {
          skipped += 1;
          continue;
        }
        throw e;
      }
    }
    const [rows] = await conn.query<any>(SNAPSHOT_SQL);
    console.log(`round ${round}: executed=${executed} skipped=${skipped}`);
    console.log('  snapshot=' + JSON.stringify(rows));
  }

  const [cnt] = await conn.query<any>(
    `SELECT
       (SELECT COUNT(*) FROM ai_workflows WHERE workflow_key='${KEY}' AND deleted_at IS NULL) AS wf,
       (SELECT COUNT(*) FROM ai_workflow_versions v JOIN ai_workflows w ON w.id=v.workflow_id
          WHERE w.workflow_key='${KEY}' AND v.version_no=1 AND v.deleted_at IS NULL) AS ver,
       (SELECT COUNT(*) FROM ai_workflow_nodes n JOIN ai_workflow_versions v ON v.id=n.version_id JOIN ai_workflows w ON w.id=v.workflow_id
          WHERE w.workflow_key='${KEY}' AND v.version_no=1) AS nodes,
       (SELECT COUNT(*) FROM sys_configs WHERE config_key='ai_workflow_channel_holding_enabled' AND deleted_at IS NULL) AS cfg`,
  );
  console.log('counts=' + JSON.stringify(cnt));

  const [cfg] = await conn.query<any>(
    `SELECT id, config_key, config_value FROM sys_configs WHERE config_key='ai_workflow_channel_holding_enabled'`,
  );
  console.log('config=' + JSON.stringify(cfg));
  await conn.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
