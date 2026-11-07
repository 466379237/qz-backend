/**
 * 定时任务面取数（不提交，只读）：scheduled_plans 的规则分布 + 小时分布
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';

function normalizeRows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}
async function q(s: any) { return normalizeRows(await getDb().execute(s)); }

async function main() {
  await initDatabase();
  const cols = await q(sql`show columns from scheduled_plans`);
  console.log('scheduled_plans 列:', cols.map((c: any) => c.Field).join(', '));

  const agg = await q(sql`
    select task_type, recur_type, enabled, count(*) as c
    from scheduled_plans
    group by task_type, recur_type, enabled
    order by c desc
  `);
  console.log('\n规则分布（task_type / recur_type / enabled）：');
  for (const r of agg) console.log(`  ${r.task_type} / ${r.recur_type} / enabled=${r.enabled} → ${r.c}`);

  const detail = await q(sql`
    select id, user_id, name, task_type, recur_type, recur_value, run_time, enabled, run_status
    from scheduled_plans
    order by id
    limit 30
  `);
  console.log('\n规则明细（前 30）：');
  for (const r of detail) {
    console.log(`  #${r.id} user=${r.user_id} ${r.name} ${r.task_type}/${r.recur_type} value=${r.recur_value} time=${r.run_time} enabled=${r.enabled} run_status=${r.run_status}`);
  }

  const users = await q(sql`
    select task_type, count(distinct user_id) as users, count(*) as rules
    from scheduled_plans where enabled = 1 and deleted_at is null
    group by task_type
  `);
  console.log('\n去重用户数：');
  for (const r of users) console.log(`  ${r.task_type}: rules=${r.rules} users=${r.users}`);

  console.log('\n近 7 天按小时分布（mode#6 热点 / mode#14 渠道 / mode#15 关注 / mode#11 周分析）：');
  const hourly = await q(sql`
    select date(created_at) as day, hour(created_at) as h, mode_id, count(*) as c
    from ai_mode_runs
    where created_at >= date_sub(curdate(), interval 7 day) and mode_id in (6,11,14,15)
    group by date(created_at), hour(created_at), mode_id
    order by day, h
  `);
  for (const r of hourly) {
    console.log(`  ${String(r.day).slice(0, 10)} ${String(r.h).padStart(2, '0')}:00 mode#${r.mode_id} → ${r.c}`);
  }

  try { await getDb().$client.end(); } catch { /* ignore */ }
  process.exit(0);
}

main().catch(async (e) => {
  console.error(e);
  try { await getDb().$client.end(); } catch { /* ignore */ }
  process.exit(1);
});
