/**
 * 执行 075 关注列表测评字段迁移
 * 运行：node scripts/run-075-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(join(__dirname, '..', 'migrations', '075AddWatchlistEvalFields.sql'), 'utf8');
const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';

const conn = await mysql.createConnection({
  uri: databaseUrl,
  multipleStatements: true,
});

try {
  await conn.query(sql);
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME, COLUMN_TYPE, COLUMN_COMMENT
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'watchlist'
       AND COLUMN_NAME IN ('dk_status', 'boll_status', 'ai_summary', 'ai_raw', 'evaluated_at')
     ORDER BY ORDINAL_POSITION`,
  );
  console.log('watchlist eval columns:', JSON.stringify(rows, null, 2));
  console.log('✔ 075 迁移完成');
} finally {
  await conn.end();
}
