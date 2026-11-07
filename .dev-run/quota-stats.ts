/**
 * 压测统计（不提交，只读）：分位数 / 稳定运营日 / 用户数 / 峰值小时
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';

function normalizeRows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}
async function q(s: any) { return normalizeRows(await getDb().execute(s)); }

function stats(list: number[]) {
  const s = [...list].sort((a, b) => a - b);
  const pick = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : 0);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    min: s[0] ?? 0,
    p50: pick(0.5),
    p75: pick(0.75),
    p90: pick(0.9),
    p95: pick(0.95),
    max: s[s.length - 1] ?? 0,
    avg: s.length ? Number((sum / s.length).toFixed(1)) : 0,
  };
}

async function main() {
  await initDatabase();

  const daily = await q(sql`
    select date(created_at) as day,
           count(*) as runs,
           coalesce(sum(greatest(1, coalesce(json_length(json_extract(request_log, '$.steps')), 1))), 0) as llm_calls,
           coalesce(sum(cost_yuan), 0) as cost_yuan
    from ai_mode_runs
    group by date(created_at)
    order by day
  `);
  const all = daily.map((d: any) => Number(d.llm_calls));
  const allCost = daily.map((d: any) => Number(d.cost_yuan));
  // 剔除 11-05 / 11-06（回归测试风暴日）后
  const clean = daily
    .filter((d: any) => !['2026-11-05', '2026-11-06'].includes(String(d.day).slice(0, 10)))
    .map((d: any) => Number(d.llm_calls));
  const cleanCost = daily
    .filter((d: any) => !['2026-11-05', '2026-11-06'].includes(String(d.day).slice(0, 10)))
    .map((d: any) => Number(d.cost_yuan));
  // 最近 7 个"稳定运营日"（10-25~10-28、11-01）
  const stableDays = ['2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28', '2026-11-01'];
  const stable = daily.filter((d: any) => stableDays.includes(String(d.day).slice(0, 10)));

  console.log('全量日调用分位：', stats(all));
  console.log('全量日成本分位：', stats(allCost.map((c: number) => Number(c.toFixed(4)))));
  console.log('剔除 11-05/11-06 后日调用分位：', stats(clean));
  console.log('剔除 11-05/11-06 后日成本分位：', stats(cleanCost.map((c: number) => Number(c.toFixed(4)))));
  console.log('稳定运营日明细：');
  for (const d of stable) {
    console.log(`  ${String(d.day).slice(0, 10)} calls=${d.llm_calls} cost=${Number(d.cost_yuan).toFixed(4)}`);
  }
  const stableCalls = stable.map((d: any) => Number(d.llm_calls));
  const stableCost = stable.map((d: any) => Number(d.cost_yuan));
  console.log('稳定运营日合计：calls=', stats(stableCalls), ' cost=', stats(stableCost.map((c: number) => Number(c.toFixed(4)))));

  const users = await q(sql`
    select count(distinct user_id) as u from ai_mode_runs
  `);
  // ai_mode_runs 是否有 user_id 列？没有就跳过
  console.log('用户数查询:', users[0]);

  const perUserDay = await q(sql`
    select date(created_at) as day, mode_id, count(*) as runs
    from ai_mode_runs
    where created_at between '2026-10-25' and '2026-11-02'
    group by date(created_at), mode_id
    order by day, runs desc
  `);
  console.log('\n稳定窗口按日按模式 runs：');
  let cur = '';
  for (const r of perUserDay) {
    const day = String(r.day).slice(0, 10);
    if (day !== cur) { cur = day; console.log(`  --- ${day} ---`); }
    console.log(`    mode#${r.mode_id} runs=${r.runs}`);
  }

  try { await getDb().$client.end(); } catch { /* ignore */ }
  process.exit(0);
}

main().catch(async (e) => {
  console.error(e);
  try { await getDb().$client.end(); } catch { /* ignore */ }
  process.exit(1);
});
