/**
 * 执行迁移 017：holding_snapshots 表新增 batch_id，snapshot_date 改为 DATETIME
 */
import mysql from 'mysql2/promise';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const DB_CONFIG = {
  host: '47.97.113.25',
  port: 3306,
  user: 'stock_user',
  password: 'StockSms2024!',
  database: 'stock_sms',
  multipleStatements: true,
};

async function main() {
  const conn = await mysql.createConnection(DB_CONFIG);

  const sql = readFileSync(join(__dirname, '..', 'migrations', '017AddBatchIdToSnapshots.sql'), 'utf-8');
  console.log('执行迁移: 017AddBatchIdToSnapshots.sql');

  // 逐条执行（避免 multipleStatements 潜在问题）
  const statements = sql.split(';').filter(s => s.trim());
  for (const stmt of statements) {
    await conn.execute(stmt.trim());
    const preview = stmt.trim().substring(0, 80);
    console.log(`  ✓ ${preview}...`);
  }

  // 为已有记录生成 batch_id
  const [rows] = await conn.execute(
    `SELECT id FROM holding_snapshots WHERE batch_id = '' LIMIT 1`
  );
  if (rows.length > 0) {
    // 按照创建时间分钟粒度分配 batch_id
    await conn.execute(`
      UPDATE holding_snapshots 
      SET batch_id = DATE_FORMAT(created_at, '%Y%m%d%H%i%s')
      WHERE batch_id = ''
    `);
    console.log('  ✓ 为已有记录生成了 batch_id');
  }

  await conn.end();
  console.log('迁移完成');
}

main().catch(err => {
  console.error('迁移失败:', err.message);
  process.exit(1);
});
