/**
 * 回填「关注股票」：把 stock_pool 中数量为 0 的股票补录到 watchlist
 *
 * 背景：
 *   库里 watchlist.source 的枚举长期停留在 ('SIGNAL','MANUAL')，
 *   而「快照上传数量=0 / 复盘清仓」自动转关注写入的是 SNAPSHOT / REVIEW，
 *   MySQL 严格模式下报 1265 Data truncated，异常被 try/catch 吞掉，
 *   导致这些股票从未真正进入关注列表（watchlist 长期为空）。
 *   表结构修复后，用本脚本把历史丢失的数据按 SNAPSHOT 来源补回。
 *
 * 口径：
 *   - 数据源仅 stock_pool 中 quantity=0 且未软删的记录；
 *   - 已存在同用户同代码的未删关注记录则跳过（天然幂等，可重复执行）；
 *   - 回填记录：source=SNAPSHOT / status=WATCHING / watch_score=0 / watch_level=NORMAL。
 *
 * 用法（在 qz-backend 目录执行）：
 *   node scripts/backfill-watchlist-from-pool.mjs            # 试运行，只打印计划
 *   node scripts/backfill-watchlist-from-pool.mjs --apply    # 实际写库
 *   node scripts/backfill-watchlist-from-pool.mjs --user=2 --apply
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';

const NOTE = '历史清仓回填：stock_pool 数量为0自动转入关注（原写入因 source 枚举缺失失败）';

function parseArgs(argv) {
  const userArg = argv.find((a) => a.startsWith('--user='));
  const user = userArg ? Number(userArg.slice('--user='.length)) : null;
  return {
    apply: argv.includes('--apply'),
    user: Number.isFinite(user) && user > 0 ? user : null,
  };
}

/** 名称兜底：空值回退代码，并按 watchlist.stock_name varchar(32) 截断 */
function normalizeName(name, code) {
  const text = String(name ?? '').trim();
  return (text || String(code)).slice(0, 32);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const conn = await mysql.createConnection(process.env.DATABASE_URL);

  try {
    const whereUser = args.user ? 'AND sp.user_id = ?' : '';
    const params = args.user ? [args.user] : [];

    const [rows] = await conn.query(
      `SELECT sp.user_id, sp.stock_code, sp.stock_name
         FROM stock_pool sp
        WHERE sp.quantity = 0
          AND sp.deleted_at IS NULL
          ${whereUser}
          AND NOT EXISTS (
            SELECT 1 FROM watchlist w
             WHERE w.user_id = sp.user_id
               AND w.stock_code COLLATE utf8mb4_unicode_ci = sp.stock_code COLLATE utf8mb4_unicode_ci
               AND w.deleted_at IS NULL
          )
        ORDER BY sp.user_id, sp.stock_code`,
      params,
    );

    const [totalRows] = args.user
      ? await conn.query(
        'SELECT COUNT(*) AS cnt FROM stock_pool WHERE quantity = 0 AND deleted_at IS NULL AND user_id = ?',
        [args.user],
      )
      : await conn.query('SELECT COUNT(*) AS cnt FROM stock_pool WHERE quantity = 0 AND deleted_at IS NULL');
    const total = Number(totalRows[0]?.cnt) || 0;

    console.log('\n========== 回填关注股票（stock_pool quantity=0 → watchlist） ==========');
    console.log(`模式: ${args.apply ? '★ 实际写库' : '○ 试运行（加 --apply 才会写库）'}`);
    console.log(`范围: ${args.user ? `user_id=${args.user}` : '全部用户'}`);
    console.log(`扫描: quantity=0 共 ${total} 条，待回填 ${rows.length} 条（已存在关注记录的已跳过）\n`);

    for (const row of rows) {
      console.log(`  user=${row.user_id} ${row.stock_code} ${row.stock_name ?? ''}`);
    }

    if (!args.apply) {
      console.log('\n试运行结束：未写库。确认无误后追加 --apply 执行。');
      return;
    }

    let inserted = 0;
    for (const row of rows) {
      await conn.execute(
        `INSERT INTO watchlist
           (uuid, user_id, stock_code, stock_name, source, note, status, watch_score, watch_level)
         VALUES (?, ?, ?, ?, 'SNAPSHOT', ?, 'WATCHING', 0, 'NORMAL')`,
        [
          randomUUID(),
          row.user_id,
          row.stock_code,
          normalizeName(row.stock_name, row.stock_code),
          NOTE,
        ],
      );
      inserted += 1;
    }

    console.log(`\n写入完成：新增 ${inserted} 条关注记录（跳过已存在 ${total - rows.length} 条）。`);
  } finally {
    await conn.end();
  }
}

main().catch((error) => {
  console.error('回填失败:', error);
  process.exit(1);
});
