// 一次性清理脚本：清除「今日盯盘 AI 分析」历史脏数据
//
// 背景：旧版本 ensureDefaultAiAnalysisRules 播种逻辑「每约 60s 软删一批旧规则、重建一批新规则」，
//       导致 scheduled_plans 中残留大量软删 AI_ANALYSIS 僵尸规则，同时 scheduled_ai_runs 中
//       同一天 / 同一 run_time 出现多条重复分析记录（如某日 09:35 重复约 19 条）。
//       本脚本按「软删」约定清理，不做物理删除，保留历史审计。
//
// 清理范围（仅 AI_ANALYSIS 相关，不影响 PLAN/WEEKLY/DELIVERY 等其它规则）：
//   1. scheduled_plans   AI_ANALYSIS 规则按 run_time 分组，保留 created_at 最新的一条，其余软删
//   2. scheduled_ai_runs 按 (plan_date, run_time) 分组，保留 created_at 最新的一条，其余软删
//
// 运行：node scripts/cleanup-ai-analysis-dups.mjs  （通过 .env 的 DATABASE_URL 直连）
import 'dotenv/config';
import mysql from 'mysql2/promise';

async function run() {
  const DATABASE_URL = process.env.DATABASE_URL;
  if (!DATABASE_URL) {
    console.error('[ERR] 缺少 DATABASE_URL 环境变量，请检查 qz-backend/.env');
    process.exit(1);
  }

  const conn = await mysql.createConnection({
    uri: DATABASE_URL,
    charset: 'utf8mb4',
    multipleStatements: true,
  });

  const now = new Date();

  try {
    // ============================================================
    // 1. AI_ANALYSIS 规则去重：按 run_time 分组，保留 created_at 最新一条
    // ============================================================
    console.log('\n[1/2] 开始清理 scheduled_plans 中的 AI_ANALYSIS 规则 ...');
    // 按 run_time 分组，仅保留每组 id 最大（最新）的一条，其余软删。
    // 用 id 而非 created_at 作为"最新"判据，避免同组 created_at 相同导致无法唯一保留。
    // 自引用子查询需包成派生表，否则 MySQL 报"Can't specify target table for update in FROM clause"。
    await conn.query(
      `UPDATE scheduled_plans sp
          SET sp.deleted_at = ?
        WHERE sp.task_type = 'AI_ANALYSIS'
          AND sp.deleted_at IS NULL
          AND sp.run_time IS NOT NULL
          AND EXISTS (
                SELECT 1
                  FROM (
                         SELECT sp2.run_time, MAX(sp2.id) AS max_id
                           FROM scheduled_plans sp2
                          WHERE sp2.task_type = 'AI_ANALYSIS'
                            AND sp2.deleted_at IS NULL
                            AND sp2.run_time IS NOT NULL
                          GROUP BY sp2.run_time
                       ) latest
                 WHERE latest.run_time = sp.run_time
                   AND sp.id < latest.max_id
              )`,
      [now],
    );

    // 统计剩余存活 AI_ANALYSIS 规则（按 run_time）
    const [ruleRows] = await conn.query(
      `SELECT run_time, COUNT(*) AS cnt
         FROM scheduled_plans
        WHERE task_type = 'AI_ANALYSIS' AND deleted_at IS NULL
        GROUP BY run_time
        ORDER BY run_time`,
    );
    console.log('[OK] scheduled_plans：存活 AI_ANALYSIS 规则 =', JSON.stringify(ruleRows));

    // ============================================================
    // 2. scheduled_ai_runs 去重：按 (plan_date, run_time) 分组，保留 created_at 最新一条
    // ============================================================
    console.log('\n[2/2] 开始清理 scheduled_ai_runs 中的重复分析记录 ...');
    // 按 (plan_date, run_time) 分组，仅保留每组 id 最大（最新）的一条，其余软删。
    // 自引用子查询包成派生表，规避 MySQL "target table" 限制。
    await conn.query(
      `UPDATE scheduled_ai_runs r
          SET r.deleted_at = ?
        WHERE r.deleted_at IS NULL
          AND r.run_time IS NOT NULL
          AND EXISTS (
                SELECT 1
                  FROM (
                         SELECT r2.plan_date, r2.run_time, MAX(r2.id) AS max_id
                           FROM scheduled_ai_runs r2
                          WHERE r2.deleted_at IS NULL
                            AND r2.run_time IS NOT NULL
                          GROUP BY r2.plan_date, r2.run_time
                       ) latest
                 WHERE latest.plan_date = r.plan_date
                   AND latest.run_time = r.run_time
                   AND r.id < latest.max_id
              )`,
      [now],
    );

    // 统计剩余存活记录（按 run_time）
    const [runRows] = await conn.query(
      `SELECT plan_date, run_time, COUNT(*) AS cnt
         FROM scheduled_ai_runs
        WHERE deleted_at IS NULL
          AND run_time IS NOT NULL
        GROUP BY plan_date, run_time
        ORDER BY plan_date DESC, run_time`,
    );
    console.log('[OK] scheduled_ai_runs：存活记录 =', JSON.stringify(runRows));

    console.log('\n[完成] 清理脚本执行成功');
  } finally {
    await conn.end();
  }
}

run().catch(err => {
  console.error('[FAIL] 清理脚本失败:', err?.message || err);
  process.exit(1);
});