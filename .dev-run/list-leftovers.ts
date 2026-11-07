import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';

(async () => {
  const c = await mysql.createConnection(CONFIG.databaseUrl);
  const [w] = await c.query(
    "select id, workflow_key, status, enabled from ai_workflows where workflow_key like 'u3%' or workflow_key like 'e1smoke%' order by id",
  ) as any;
  console.log('workflows', w);
  const [a] = await c.query(
    "select target_key, count(*) n from ai_workflow_audit_logs where target_key like 'u3%' group by target_key",
  ) as any;
  console.log('audit', a);
  const [p] = await c.query("select id, asset_key from ai_prompt_assets where asset_key like 'u3%'") as any;
  console.log('promptAssets', p);
  const [r] = await c.query("select count(*) n from ai_workflow_runs where biz_key like 'review_overview:%'") as any;
  console.log('reviewRuns', r);
  await c.end();
})();
