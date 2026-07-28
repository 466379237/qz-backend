/**
 * 独立执行 050 迁移：新增 pullback_line_loss 字典
 * 避免重复执行 001Init.sql 等已完成迁移
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseSqlFile(filePath) {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map(s => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(s => s.length > 0);
}

async function run() {
  const connection = await mysql.createConnection(process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms');
  console.log('已连接到数据库');

  const statements = parseSqlFile(join(__dirname, '..', 'migrations', '050AddPullbackLineLossDict.sql'));
  for (const stmt of statements) {
    await connection.execute(stmt);
    console.log('执行语句:', stmt.slice(0, 80) + (stmt.length > 80 ? '...' : ''));
  }

  console.log('050AddPullbackLineLossDict.sql 迁移完成');
  await connection.end();
}

run().catch(err => {
  console.error('迁移失败:', err.message);
  process.exit(1);
});
