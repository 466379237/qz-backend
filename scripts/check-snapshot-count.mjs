/**
 * 检查 holding_snapshots 表中 000063 的记录数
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

  // 查询指定股票的记录数
  const [allRecords] = await conn.execute(`
    SELECT id, stock_code, stock_name, snapshot_date, quantity, created_at
    FROM holding_snapshots
    WHERE stock_code = '000063'
    ORDER BY snapshot_date DESC
  `);

  console.log(`\n000063 的总记录数: ${allRecords.length}`);
  console.table(allRecords);

  // 也查一下所有记录总数
  const [total] = await conn.execute(`SELECT COUNT(*) as total FROM holding_snapshots`);
  console.log(`\nholding_snapshots 表总记录数: ${JSON.stringify(total[0])}`);

  // 查所有 distinct stock codes
  const [codes] = await conn.execute(`SELECT DISTINCT stock_code FROM holding_snapshots`);
  console.log('\n所有股票代码:', codes.map(r => r.stock_code).join(', '));

  await conn.end();
}

main().catch(console.error);
