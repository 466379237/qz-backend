/**
 * 创建股票实时价格表
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';

const url = process.env.DATABASE_URL;

async function main() {
  console.log('正在连接数据库...');
  const conn = await mysql.createConnection({ uri: url });
  console.log('数据库连接成功\n');

  try {
    console.log('→ 创建 stock_prices 表...');
    await conn.execute(`
      CREATE TABLE IF NOT EXISTS stock_prices (
        id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '主键ID',
        stock_code VARCHAR(10) NOT NULL UNIQUE COMMENT '股票代码',
        stock_name VARCHAR(32) NOT NULL COMMENT '股票名称',
        current_price DECIMAL(10,3) NOT NULL COMMENT '当前价格',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间'
      ) COMMENT='股票实时价格表 - 存储从外部API同步的实时股价'
    `);
    console.log('✓ stock_prices 表创建成功\n');
  } catch (error) {
    console.error('✗ 操作失败:', error.message);
    throw error;
  } finally {
    await conn.end();
    console.log('数据库连接已关闭');
  }
}

main().catch(err => {
  console.error('\n错误:', err.message);
  process.exit(1);
});
