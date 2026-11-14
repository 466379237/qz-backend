/**
 * AI 工作流灰度观察日报（只读）
 *
 * 用途：阶段 B「连续 3 个交易日观察成功率」的固定读数工具。
 * 只执行 SELECT，不写任何表、不触发任何 LLM 调用。
 *
 * 用法：
 *   npx tsx scripts/ai-workflow-observation.ts            # 最近 7 个自然日汇总
 *   npx tsx scripts/ai-workflow-observation.ts 2026-11-13 # 指定日 + 当日按工作流明细
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

interface DayMetrics {
  date: string;
  dow: number;
  total: number;
  success: number;
  partial: number;
  failed: number;
  waiting: number;
  fallback: number;
  quotaBlocked: number;
  p95Ms: number | null;
  costYuan: number;
}

const DATABASE_URL = process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms';

function parseDbUrl(url: string) {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 3306),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: parsed.pathname.replace(/^\//, ''),
  };
}

function p95(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[index];
}

function pct(numerator: number, denominator: number): string {
  if (!denominator) return '-';
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

const WEEKDAY_CN = ['', '周日', '周一', '周二', '周三', '周四', '周五', '周六'];

async function main() {
  const targetDate = (process.argv[2] || '').trim();
  const conn = await mysql.createConnection(parseDbUrl(DATABASE_URL));

  const [dayRows]: any = await conn.query(`
    SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS d,
           DAYOFWEEK(DATE(created_at)) AS dow,
           COUNT(*) AS total,
           SUM(status = 'SUCCESS') AS success,
           SUM(status = 'PARTIAL') AS partial,
           SUM(status = 'FAILED') AS failed,
           SUM(status = 'WAITING_APPROVAL') AS waiting,
           SUM(fallback_used = 1) AS fallback,
           COALESCE(SUM(cost_yuan), 0) AS cost
    FROM ai_workflow_runs
    WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
    GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d'), DAYOFWEEK(DATE(created_at))
    ORDER BY d
  `);

  const [durRows]: any = await conn.query(`
    SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS d, duration_ms
    FROM ai_workflow_runs
    WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
  `);
  const durationsByDay = new Map<string, number[]>();
  for (const row of durRows) {
    const key = String(row.d);
    const list = durationsByDay.get(key) ?? [];
    list.push(Number(row.duration_ms) || 0);
    durationsByDay.set(key, list);
  }

  const [quotaRows]: any = await conn.query(`
    SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS d, COUNT(*) AS cnt
    FROM ai_workflow_runs
    WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
      AND error_code_name LIKE 'QUOTA_%'
    GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d')
  `);
  const quotaByDay = new Map<string, number>();
  for (const row of quotaRows) quotaByDay.set(String(row.d), Number(row.cnt));

  const metrics: DayMetrics[] = dayRows.map((row: any) => {
    const date = String(row.d);
    return {
      date,
      dow: Number(row.dow),
      total: Number(row.total),
      success: Number(row.success),
      partial: Number(row.partial),
      failed: Number(row.failed),
      waiting: Number(row.waiting),
      fallback: Number(row.fallback),
      quotaBlocked: quotaByDay.get(date) ?? 0,
      p95Ms: p95(durationsByDay.get(date) ?? []),
      costYuan: Number(Number(row.cost).toFixed(4)),
    };
  });

  console.log('\n=== AI 工作流观察：近 7 日 ===');
  console.log('日期        星期  总数  成功 部分 失败 待审  成功率   回落率  配额拦截  P95(ms)  成本(元)');
  for (const m of metrics) {
    const okRate = pct(m.success + m.partial, m.total);
    const fbRate = pct(m.fallback, m.total);
    console.log(
      `${m.date}  ${WEEKDAY_CN[m.dow]}  ${String(m.total).padStart(4)}  ${String(m.success).padStart(4)} `
      + `${String(m.partial).padStart(4)} ${String(m.failed).padStart(4)} ${String(m.waiting).padStart(4)}  `
      + `${okRate.padStart(7)}  ${fbRate.padStart(7)}  ${String(m.quotaBlocked).padStart(8)}  `
      + `${String(m.p95Ms ?? '-').padStart(7)}  ${String(m.costYuan).padStart(8)}`,
    );
  }
  console.log('\n口径：成功率=(SUCCESS+PARTIAL)/总数；回落率=fallback_used/总数；配额拦截=error_code_name 前缀 QUOTA_。');
  console.log('说明：仅按周一~周五粗略判定交易日，法定节假日需人工核对。');

  const day = targetDate || (metrics.length ? metrics[metrics.length - 1].date : '');
  if (!day) {
    await conn.end();
    return;
  }

  const [wfRows]: any = await conn.query(
    `SELECT w.workflow_key,
            COUNT(*) AS total,
            SUM(r.status = 'SUCCESS') AS success,
            SUM(r.status = 'PARTIAL') AS partial,
            SUM(r.status = 'FAILED') AS failed,
            SUM(r.fallback_used = 1) AS fallback,
            COALESCE(SUM(r.cost_yuan), 0) AS cost,
            COUNT(DISTINCT r.error_code_name) AS err_kinds
     FROM ai_workflow_runs r
     LEFT JOIN ai_workflows w ON w.id = r.workflow_id
     WHERE DATE_FORMAT(r.created_at, '%Y-%m-%d') = ?
     GROUP BY w.workflow_key ORDER BY total DESC`,
    [day],
  );

  console.log(`\n=== ${day} 按工作流明细 ===`);
  console.log('workflow_key                    总数 成功 部分 失败 回落 成本(元) 错误类型数');
  for (const row of wfRows) {
    console.log(
      `${String(row.workflow_key ?? '(unknown)').padEnd(30)} `
      + `${String(row.total).padStart(4)} ${String(row.success).padStart(4)} ${String(row.partial).padStart(4)} `
      + `${String(row.failed).padStart(4)} ${String(row.fallback).padStart(4)} `
      + `${String(Number(row.cost).toFixed(4)).padStart(8)} ${String(row.err_kinds).padStart(8)}`,
    );
  }

  const [errRows]: any = await conn.query(
    `SELECT error_code_name, COUNT(*) AS cnt
     FROM ai_workflow_runs
     WHERE DATE_FORMAT(created_at, '%Y-%m-%d') = ? AND error_code_name IS NOT NULL
     GROUP BY error_code_name ORDER BY cnt DESC`,
    [day],
  );
  if (errRows.length) {
    console.log(`\n=== ${day} 失败错误码分布 ===`);
    for (const row of errRows) console.log(`  ${String(row.error_code_name).padEnd(32)} ${row.cnt}`);
  }

  await conn.end();
}

main().catch((error) => {
  console.error('观察脚本执行失败:', error?.message || error);
  process.exit(1);
});
