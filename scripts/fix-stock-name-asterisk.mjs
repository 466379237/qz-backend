/**
 * 修复 stock_name 中 \*ST 前缀不一致的问题
 * 将 \*ST闻泰 统一改为 *ST闻泰
 * 
 * 涉及所有含 stock_name 列的表
 * 用法: node scripts/fix-stock-name-asterisk.mjs
 * 默认读取 DATABASE_URL 环境变量，否则使用本地默认连接
 */
import mysql from 'mysql2/promise';

const DATABASE_URL = process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms';

/** 所有含 stock_name 列的表 */
const TABLES = [
  'stock_pool',
  'trades',
  'trading_rounds',
  'signals',
  'weekly_plans',
  'watchlist',
  'stock_prices',
  'holding_snapshots',
  'review_holdings',
];

async function main() {
  const conn = await mysql.createConnection(DATABASE_URL);
  let totalAffected = 0;

  console.log('===== 修复 stock_name 中 \\*ST → *ST =====\n');

  for (const table of TABLES) {
    // 先查询受影响行数
    const [countRows] = await conn.execute(
      `SELECT COUNT(*) AS cnt FROM \`${table}\` WHERE stock_name LIKE '%\\\\*ST%'`
    );
    const count = countRows[0].cnt;

    if (count === 0) {
      console.log(`  ${table}: 无受影响记录，跳过`);
      continue;
    }

    // 执行修复
    const [result] = await conn.execute(
      `UPDATE \`${table}\` SET stock_name = REPLACE(stock_name, '\\\\*ST', '*ST') WHERE stock_name LIKE '%\\\\*ST%'`
    );

    console.log(`  ${table}: 修复 ${result.affectedRows} 条记录`);
    totalAffected += result.affectedRows;
  }

  console.log(`\n===== 修复完成，共修复 ${totalAffected} 条记录 =====`);

  // 验证：确认没有漏网之鱼
  console.log('\n----- 验证：检查是否还有残留 -----');
  for (const table of TABLES) {
    const [rows] = await conn.execute(
      `SELECT COUNT(*) AS cnt FROM \`${table}\` WHERE stock_name LIKE '%\\\\*ST%'`
    );
    if (rows[0].cnt > 0) {
      console.log(`  ⚠️ ${table}: 仍有 ${rows[0].cnt} 条未修复`);
    }
  }
  console.log('  验证完成');

  await conn.end();
}

main().catch(console.error);