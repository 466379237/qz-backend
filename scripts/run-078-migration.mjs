/**
 * 执行 078 SKDJ 指标迁移（字典 + 三张表字段）
 * 运行：node scripts/run-078-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(join(__dirname, '..', 'migrations', '078AddSkdjStatus.sql'), 'utf8');
const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';

const conn = await mysql.createConnection({
  uri: databaseUrl,
  multipleStatements: true,
});

try {
  // 按语句执行：字段已存在时跳过，字典可重复幂等
  const statements = sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    try {
      await conn.query(stmt);
    } catch (err) {
      // ER_DUP_FIELDNAME：列已存在则忽略
      if (err?.errno === 1060 || err?.code === 'ER_DUP_FIELDNAME') {
        console.warn('跳过已存在字段:', err.message);
        continue;
      }
      throw err;
    }
  }

  const [rows] = await conn.query(
    `SELECT dict_label, dict_value, sort
     FROM data_dicts
     WHERE dict_key = 'skdj_status' AND dict_row_type = 'ITEM'
     ORDER BY sort`,
  );
  console.log('skdj_status 字典项:', JSON.stringify(rows, null, 2));
  console.log('✔ 078 迁移完成');
} finally {
  await conn.end();
}
