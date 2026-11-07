/**
 * 日级配额阈值压测取数（不提交，只读）
 *
 * 输出：
 *   A. ai_mode_runs 总量与时间范围
 *   B. 全部历史按自然日聚合：runs / llm_calls / cost（与 dailyQuota.readDailyUsage 同口径）
 *   C. 按 ai_modes 维度聚合：次数、平均/最大单次调用、成本
 *   D. ai_workflows 的 9 条链路定义（maxLlmCalls / 触发方式），供理论值推算
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';

function normalizeRows(raw: any): any[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
  return Array.isArray(raw) ? raw : [];
}

async function q(statement: any): Promise<any[]> {
  return normalizeRows(await getDb().execute(statement));
}

async function main() {
  await initDatabase();

  console.log('\n[A] ai_mode_runs 总量');
  const meta = await q(sql`
    select count(*) as c, min(created_at) as mn, max(created_at) as mx,
           count(distinct date(created_at)) as days
    from ai_mode_runs
  `);
  console.log(meta[0]);

  console.log('\n[B] 按自然日聚合（全量历史）');
  const daily = await q(sql`
    select date(created_at) as day,
           count(*) as runs,
           coalesce(sum(greatest(1, coalesce(json_length(json_extract(request_log, '$.steps')), 1))), 0) as llm_calls,
           coalesce(sum(cost_yuan), 0) as cost_yuan
    from ai_mode_runs
    group by date(created_at)
    order by day
  `);
  const calls = daily.map((d: any) => Number(d.llm_calls));
  const sorted = [...calls].sort((a, b) => a - b);
  const p = (pct: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(pct * sorted.length) - 1)] : 0);
  const avg = calls.length ? calls.reduce((a, b) => a + b, 0) / calls.length : 0;
  console.log(`活跃天数 ${daily.length}，日均 ${avg.toFixed(2)} 次，p50=${p(0.5)}，p95=${p(0.95)}，max=${Math.max(...calls, 0)}`);
  for (const d of daily) {
    console.log(`  ${String(d.day).slice(0, 10)}  runs=${d.runs}  llm_calls=${d.llm_calls}  cost=${Number(d.cost_yuan).toFixed(4)}`);
  }

  console.log('\n[C] 按模式聚合');
  const byMode = await q(sql`
    select m.id, m.mode_name, m.run_mode,
           count(r.id) as runs,
           coalesce(sum(greatest(1, coalesce(json_length(json_extract(r.request_log, '$.steps')), 1))), 0) as llm_calls,
           coalesce(max(greatest(1, coalesce(json_length(json_extract(r.request_log, '$.steps')), 1))), 0) as max_calls,
           coalesce(avg(greatest(1, coalesce(json_length(json_extract(r.request_log, '$.steps')), 1))), 0) as avg_calls,
           coalesce(sum(r.cost_yuan), 0) as cost_yuan
    from ai_mode_runs r
    left join ai_modes m on m.id = r.mode_id
    group by m.id, m.mode_name, m.run_mode
    order by llm_calls desc
  `);
  for (const m of byMode) {
    console.log(`  mode#${m.id} ${m.mode_name} (${m.run_mode}) runs=${m.runs} calls=${m.llm_calls} avg=${Number(m.avg_calls).toFixed(2)} max=${m.max_calls} cost=${Number(m.cost_yuan).toFixed(4)}`);
  }

  console.log('\n[D] 9 条链路定义');
  const wfs = await q(sql`
    select w.workflow_key, w.status,
           v.version_no, v.status as version_status,
           v.definition
    from ai_workflows w
    left join ai_workflow_versions v on v.id = w.current_version_id
    where w.workflow_key in (
      'stock_eval_v1','investment_event_v1','scheduled_ai_watch_v1','hotspot_query_v1',
      'watchlist_purchase_v1','channel_holding_v1','review_overview_v1','review_stock_v1','hotspot_weekly_review_v1'
    )
    order by w.workflow_key
  `);
  for (const w of wfs) {
    let def: any = w.definition ?? {};
    if (typeof def === 'string') {
      try { def = JSON.parse(def); } catch { def = {}; }
    }
    const limits = def.limits ?? def.config?.limits ?? {};
    const nodes = Array.isArray(def.nodes) ? def.nodes : [];
    const llmNodes = nodes.filter((n: any) => String(n.type).toUpperCase() === 'LLM');
    console.log(`  ${w.workflow_key} status=${w.status} v${w.version_no}(${w.version_status}) maxLlmCalls=${limits.maxLlmCalls} maxSteps=${limits.maxSteps} llmNodes=${llmNodes.length} nodes=${nodes.length} keys=${Object.keys(def).join(',')}`);
  }

  console.log('\n[E] 近 14 天按日 × 模式');
  const dailyMode = await q(sql`
    select date(r.created_at) as day, coalesce(m.mode_name, concat('mode#', r.mode_id)) as mode_name,
           count(*) as runs,
           coalesce(sum(greatest(1, coalesce(json_length(json_extract(r.request_log, '$.steps')), 1))), 0) as llm_calls,
           coalesce(sum(r.cost_yuan), 0) as cost_yuan
    from ai_mode_runs r
    left join ai_modes m on m.id = r.mode_id
    where r.created_at >= date_sub(curdate(), interval 13 day)
    group by date(r.created_at), r.mode_id, m.mode_name
    order by day, llm_calls desc
  `);
  let currentDay = '';
  for (const row of dailyMode) {
    const day = String(row.day).slice(0, 10);
    if (day !== currentDay) {
      currentDay = day;
      console.log(`  --- ${day} ---`);
    }
    console.log(`    ${row.mode_name}  runs=${row.runs}  calls=${row.llm_calls}  cost=${Number(row.cost_yuan).toFixed(4)}`);
  }

  try {
    await getDb().$client.end();
  } catch {
    // ignore
  }
  process.exit(0);
}

main().catch(async (err) => {
  console.error('取数异常:', err);
  try {
    await getDb().$client.end();
  } catch {
    // ignore
  }
  process.exit(1);
});
