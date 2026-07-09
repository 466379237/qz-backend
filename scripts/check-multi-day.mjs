/**
 * 检查哪些股票有多天快照记录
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

  // 查询每个股票有多少不同的快照日期
  const [multiDay] = await conn.execute(`
    SELECT stock_code, stock_name, COUNT(DISTINCT snapshot_date) as day_count, 
           MIN(snapshot_date) as first_date, MAX(snapshot_date) as last_date
    FROM holding_snapshots
    GROUP BY stock_code, stock_name
    ORDER BY day_count DESC, stock_code
  `);

  console.log('\n各股票快照天数统计:');
  console.table(multiDay);

  // 查所有 distinct 日期
  const [dates] = await conn.execute(`SELECT DISTINCT snapshot_date FROM holding_snapshots ORDER BY snapshot_date`);
  console.log('\n所有快照日期:', dates.map(r => r.snapshot_date).join(', '));

  await conn.end();
}

main().catch(console.error);
