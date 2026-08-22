// 直接执行 105 迁移（review_holdings 加列 + 回补）
// 由于 migrations/migrate.ts 中 parseSqlFile 会按 ; 拆分，破坏 105 中的 PREPARE/EXECUTE 语句块，
// 因此用独立脚本直接用 mysql2 connection.query() 一次性跑整条 SQL。
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..');

/**
 * 解析 SQL 文件为可执行语句列表：
 *   - 默认按 ; 分，但处理 DELIMITER 风格外的 PREPARE 块；
 *   - 本实现采用"最安全策略"：整个文件作为单条语句执行（multiStatements=true），
 *     让 MySQL 服务端自己解析。
 */
function readSql(filename) {
  return readFileSync(join(PROJECT_ROOT, 'migrations', filename), 'utf8');
}

async function run() {
  const DATABASE_URL = process.env.DATABASE_URL;
  if (!DATABASE_URL) {
    console.error('[ERR] 缺少 DATABASE_URL 环境变量，请检查 qz-backend/.env');
    process.exit(1);
  }

  const conn = await mysql.createConnection({
    uri: DATABASE_URL,
    multipleStatements: true,
    charset: 'utf8mb4',
  });

  try {
    const sql = readSql('105AddStockSourceToReviewHoldings.sql');
    console.log('[INFO] 开始执行 105 迁移...');
    await conn.query(sql);
    console.log('[OK] 105 迁移执行成功');

    // 验证：DESCRIBE review_holdings 确认列存在
    const [cols] = await conn.query('DESCRIBE review_holdings');
    const wanted = ['stock_source', 'channel_buy_range', 'channel_stop_loss_range', 'channel_position'];
    const colNames = cols.map(c => c.Field);
    const missing = wanted.filter(w => !colNames.includes(w));
    if (missing.length) {
      console.error('[FAIL] 新增列缺失:', missing);
      process.exit(2);
    }
    console.log('[OK] 列已新增:', wanted);

    // 回补效果统计
    const [[cntRow]] = await conn.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN stock_source IS NULL THEN 1 ELSE 0 END) AS still_null
         FROM review_holdings`
    );
    console.log(
      `[INFO] review_holdings 总计 ${cntRow.total} 行，`,
      `其中 stock_source 仍为空 ${cntRow.still_null || 0} 行。`
    );
  } finally {
    await conn.end();
  }
}

run().catch(err => {
  console.error('[FAIL] 105 迁移失败:', err?.message || err);
  process.exit(1);
});
