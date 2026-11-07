import 'dotenv/config';
import { eq, inArray, sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { aiWorkflows, aiWorkflowRuns, stockPool, sysConfigs, users } from '../src/db/schema.js';

const SWITCH_KEYS = [
  'ai_workflow_enabled',
  'ai_workflow_rollout_user_ids',
  'ai_workflow_hotspot_query_enabled',
  'ai_workflow_hotspot_query_v1_write_enabled',
  'ai_workflow_node_timeout_ms',
  'ai_workflow_write_claims_retention_days',
];

async function main() {
  await initDatabase();
  const db = getDb();

  const cfgs = await db.select().from(sysConfigs).where(inArray(sysConfigs.configKey, SWITCH_KEYS));
  console.log('===== switches =====');
  for (const k of SWITCH_KEYS) {
    const row = cfgs.find((c: any) => c.configKey === k);
    console.log(`  ${k} = ${row ? JSON.stringify(row.configValue) : '<missing>'}`);
  }

  const wf = await db.select().from(aiWorkflows).where(eq(aiWorkflows.workflowKey, 'hotspot_query_v1')).limit(1);
  console.log('===== hotspot_query_v1 =====');
  console.log(`  enabled=${wf[0]?.isEnabled} version=${wf[0]?.currentVersionId}`);

  const runs = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns);
  const claims: any = await db.execute(sql`select count(*) as c from ai_workflow_write_claims`);
  const pool = await db.select({ id: stockPool.id }).from(stockPool);
  const testUsers = await db.select({ id: users.id }).from(users).where(eq(users.username, 'QUOTA_verify'));

  console.log('===== baseline =====');
  console.log(`  runs=${runs.length} claims=${Number(claims[0]?.[0]?.c ?? claims[0]?.c ?? 0)} stock_pool=${pool.length} testUser=${testUsers.length}`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
