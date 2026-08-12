/**
 * 执行 087 定时计划执行状态字段迁移
 * 运行：node scripts/run-087-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(join(__dirname, '..', 'migrations', '087AddScheduledPlanRunStatus.sql'), 'utf8');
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
    `SELECT COLUMN_NAME, COLUMN_DEFAULT
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'scheduled_plans'
       AND COLUMN_NAME IN ('run_status', 'status_date')`,
  );
  console.log('scheduled_plans 新字段:', JSON.stringify(cols, null, 2));
  console.log('✔ 087 迁移完成');
} finally {
  await conn.end();
}
