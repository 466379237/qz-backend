import 'dotenv/config';
import mysql from 'mysql2/promise';

const url = process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms';
const conn = await mysql.createConnection(url);

// 幂等：先检查列是否已存在
const [rows] = await conn.execute(
  `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_pool' AND COLUMN_NAME = 'pullback_sell_percent'`
);
if (rows[0].c > 0) {
  console.log('pullback_sell_percent 列已存在，跳过');
} else {
  await conn.execute(
    `ALTER TABLE stock_pool ADD COLUMN pullback_sell_percent DECIMAL(10,2) NULL COMMENT '止盈止损-回落卖出百分比(%)' AFTER is_pullback_sell`
  );
  console.log('121 迁移执行成功：stock_pool.pullback_sell_percent 已新增');
}
await conn.end();
