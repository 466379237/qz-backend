/**
 * 执行 081 股票来源别名归一化
 * 运行：node scripts/run-081-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(join(__dirname, '..', 'migrations', '081NormalizeStockSource.sql'), 'utf8');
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
    const [result] = await conn.query(stmt);
    console.log('affectedRows:', result?.affectedRows ?? result);
  }

  const [rows] = await conn.query(
    `SELECT stock_source, COUNT(*) AS c
     FROM stock_pool
     WHERE deleted_at IS NULL
     GROUP BY stock_source
     ORDER BY c DESC`,
  );
  console.log('归一化后 stock_source 分布:', JSON.stringify(rows, null, 2));
  console.log('✔ 081 迁移完成');
} finally {
  await conn.end();
}
