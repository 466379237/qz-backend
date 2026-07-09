/**
 * 修复 holding_snapshots 表中字段名称错误的问题
 * 某些记录的 stock_name 存成了 stock_code（如 "000063" 应为 "中兴通讯"）
 * 
 * 从 trades 表中获取正确的股票名称来修复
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

  // 查询 holding_snapshots 表中 stock_name 看起来像代码的记录
  const [badRows] = await conn.execute(`
    SELECT id, stock_code, stock_name
    FROM holding_snapshots
    WHERE stock_name REGEXP '^[0-9]+$'
       OR stock_name = stock_code
  `);

  console.log(`发现 ${badRows.length} 条 name=code 的异常记录:`);
  console.table(badRows);

  for (const row of badRows) {
    // 从 trades 表获取正确的股票名称
    const [trades] = await conn.execute(
      `SELECT stock_name FROM trades WHERE stock_code = ? AND deleted_at IS NULL LIMIT 1`,
      [row.stock_code]
    );

    if (trades.length > 0) {
      const correctName = trades[0].stock_name;
      await conn.execute(
        `UPDATE holding_snapshots SET stock_name = ? WHERE id = ?`,
        [correctName, row.id]
      );
      console.log(`  ✅ ${row.stock_code}: "${row.stock_name}" → "${correctName}" (ID=${row.id})`);
    } else {
      console.log(`  ⚠️  ${row.stock_code}: 未在 trades 表中找到对应记录，跳过`);
    }
  }

  await conn.end();
  console.log('\n修复完成');
}

main().catch(console.error);
