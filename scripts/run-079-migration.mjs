/**
 * 执行 079 关注股购入检查迁移（JSON 列 + AI 配置键）
 * 运行：node scripts/run-079-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(
  join(__dirname, '..', 'migrations', '079AddWatchlistPurchaseCheck.sql'),
  'utf8',
);
const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';

const conn = await mysql.createConnection({
  uri: databaseUrl,
  multipleStatements: true,
});

try {
  const statements = sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    try {
      await conn.query(stmt);
    } catch (err) {
      if (err?.errno === 1060 || err?.code === 'ER_DUP_FIELDNAME') {
        console.warn('跳过已存在字段:', err.message);
        continue;
      }
      throw err;
    }
  }

  const [cols] = await conn.query(
    `SELECT COLUMN_NAME, DATA_TYPE
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'review_records'
       AND COLUMN_NAME = 'watchlist_purchase_check'`,
  );
  console.log('watchlist_purchase_check 列:', JSON.stringify(cols, null, 2));

  const [cfgs] = await conn.query(
    `SELECT config_key, config_name
     FROM sys_configs
     WHERE config_key IN ('watchlist_purchase_ai_mode_id', 'watchlist_purchase_ai_model_id')
       AND deleted_at IS NULL`,
  );
  console.log('配置键:', JSON.stringify(cfgs, null, 2));
  console.log('✔ 079 迁移完成');
} finally {
  await conn.end();
}
