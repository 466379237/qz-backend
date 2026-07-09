/**
 * 迁移后检查：batch_id 是否设置、snapshot_date 格式、listBatches 能否返回数据
 */
import mysql from 'mysql2/promise';

const DB_CONFIG = {
  host: '47.97.113.25',
  port: 3306,
  user: 'stock_user',
  password: 'StockSms2024!',
  database: 'stock_sms',
};

async function main() {
  const conn = await mysql.createConnection(DB_CONFIG);

  // 1. 检查总记录数及 batch_id 空值
  const [stats] = await conn.execute(`
    SELECT 
      COUNT(*) as total,
      SUM(CASE WHEN batch_id = '' THEN 1 ELSE 0 END) as empty_batch,
      SUM(CASE WHEN batch_id IS NULL THEN 1 ELSE 0 END) as null_batch
    FROM holding_snapshots
  `);
  console.log('记录统计:', stats[0]);

  // 2. 查看几条 sample 记录
  const [samples] = await conn.execute(`
    SELECT id, batch_id, snapshot_date, stock_code, stock_name
    FROM holding_snapshots
    ORDER BY id DESC
    LIMIT 5
  `);
  console.log('\n最新 5 条记录:');
  console.table(samples);

  // 3. 按 batch_id 分组统计
  const [groups] = await conn.execute(`
    SELECT batch_id, snapshot_date, COUNT(*) as stock_count
    FROM holding_snapshots
    GROUP BY batch_id, snapshot_date
    ORDER BY snapshot_date DESC
  `);
  console.log('\n分组统计:');
  console.table(groups);

  // 4. 检查 snapshot_date 的数据类型
  const [cols] = await conn.execute(`SHOW COLUMNS FROM holding_snapshots WHERE Field = 'snapshot_date'`);
  console.log('\nsnapshot_date 列定义:', cols[0]);

  await conn.end();
}

main().catch(console.error);
