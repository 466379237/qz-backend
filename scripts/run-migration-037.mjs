/**
 * 执行迁移 037：增大 calendar_events.color 列长度至 varchar(30)
 */
import mysql from 'mysql2/promise';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DB_CONFIG = {
  host: 'localhost',
  port: 3306,
  user: 'root',
  password: 'password',
  database: 'stock_sms',
  multipleStatements: true,
};

async function main() {
  const conn = await mysql.createConnection(DB_CONFIG);

  const sql = readFileSync(join(__dirname, '..', 'migrations', '037ExtendCalendarEventColor.sql'), 'utf-8');
  console.log('执行迁移: 037ExtendCalendarEventColor.sql');

  const statements = sql.split(';').filter(s => s.trim());
  for (const stmt of statements) {
    await conn.execute(stmt.trim());
    const preview = stmt.trim().substring(0, 80);
    console.log(`  ✓ ${preview}...`);
  }

  await conn.end();
  console.log('迁移完成');
}

main().catch(err => {
  console.error('迁移失败:', err.message);
  process.exit(1);
});
