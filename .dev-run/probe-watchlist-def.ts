import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [r]: any = await c.query(
    `SELECT w.id wid, w.workflow_key, w.deleted_at, v.id vid, v.version_no, v.status, v.definition_hash
     FROM ai_workflows w LEFT JOIN ai_workflow_versions v ON v.workflow_id = w.id
     WHERE w.workflow_key = 'watchlist_purchase_v1'`,
  );
  console.log(JSON.stringify(r, null, 2));
  await c.end();
  process.exit(0);
})();
