import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';

async function main() {
  await initDatabase();
  const db = getDb();

  const perUser: any = await db.execute(sql`
    select user_id, count(*) as c
    from watchlist
    where status = 'WATCHING' and deleted_at is null
    group by user_id
    order by c desc
  `);
  console.log('===== 当前 WATCHING 关注股 / 用户 =====');
  const list = (perUser[0] as any[]) || [];
  console.log(list.map((r) => `user ${r.user_id}: ${r.c}`).join('\n') || '(空)');
  const counts = list.map((r) => Number(r.c));
  if (counts.length) {
    console.log(`用户数=${counts.length} min=${Math.min(...counts)} max=${Math.max(...counts)} avg=${(counts.reduce((a, b) => a + b, 0) / counts.length).toFixed(1)}`);
  }

  const hist: any = await db.execute(sql`
    select json_length(watchlist_purchase_check, '$.items') as n, count(*) as c
    from review_records
    where watchlist_purchase_check is not null and deleted_at is null
    group by n
    order by n
  `);
  console.log('===== 历史 review_records.watchlistPurchaseCheck 条目数分布 =====');
  console.log(((hist[0] as any[]) || []).map((r) => `items=${r.n}: ${r.c} 条复盘`).join('\n') || '(空)');

  const modes: any = await db.execute(sql`
    select id, mode_name, enabled, run_mode
    from ai_modes
    where mode_name like '%关注股购入检查%' and deleted_at is null
  `);
  console.log('===== 关注股购入检查 AI 模式 =====');
  console.log(((modes[0] as any[]) || []).map((r) => `id=${r.id} name=${r.mode_name} enabled=${r.enabled} runMode=${r.run_mode}`).join('\n') || '(空)');

  const modeIds = ((modes[0] as any[]) || []).map((r) => Number(r.id));
  if (modeIds.length) {
    const runs: any = await db.execute(sql`
      select date(created_at) as d, count(*) as c, sum(status = 'success') as ok, sum(status <> 'success') as bad
      from ai_mode_runs
      where mode_id in (${sql.join(modeIds.map((id) => sql`${id}`), sql`, `)})
      group by date(created_at)
      order by d desc
      limit 14
    `);
    console.log('===== 近 14 天关注股购入检查 AI 调用（按天） =====');
    console.log(((runs[0] as any[]) || []).map((r) => `${r.d}: total=${r.c} ok=${r.ok} bad=${r.bad}`).join('\n') || '(空)');
  }

  // 待办中的当日复盘：查看最可能作为本次测试的 review
  const recent: any = await db.execute(sql`
    select id, user_id, review_time, status,
           json_unquote(json_extract(watchlist_purchase_check, '$.status')) as check_status,
           json_length(watchlist_purchase_check, '$.items') as n
    from review_records
    where deleted_at is null
    order by id desc
    limit 10
  `);
  console.log('===== 最近 10 条复盘 =====');
  console.log(((recent[0] as any[]) || []).map((r) => `id=${r.id} user=${r.user_id} time=${r.review_time} status=${r.status} check=${r.check_status} items=${r.n}`).join('\n') || '(空)');
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
