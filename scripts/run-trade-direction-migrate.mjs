/**
 * 执行 007AddTradeDirection.sql 迁移脚本
 * 连接远程数据库，插入交易方向字典数据
 */
import mysql from 'mysql2/promise';

const DATABASE_URL = 'mysql://stock_user:StockSms2024%21@47.97.113.25:3306/stock_sms?charset=utf8mb4';

async function main() {
  console.log('连接数据库...');
  const connection = await mysql.createConnection(DATABASE_URL);

  // 检查当前数据
  const [before] = await connection.execute(
    "SELECT id, dict_label, dict_value FROM data_dicts WHERE dict_type = 'trade_direction'"
  );
  console.log('迁移前 trade_direction 记录:', before);

  // 清空占位数据
  await connection.execute("DELETE FROM data_dicts WHERE dict_type = 'trade_direction'");
  console.log('已清空 trade_direction 占位数据');

  // 插入正确的字典值
  const now = new Date();
  await connection.execute(
    `INSERT INTO data_dicts (dict_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, TRUE, ?, ?)`,
    ['trade_direction', '交易方向', 'trade_direction', '买入', 'BUY', 1, now, now]
  );
  await connection.execute(
    `INSERT INTO data_dicts (dict_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, TRUE, ?, ?)`,
    ['trade_direction', '交易方向', 'trade_direction', '卖出', 'SELL', 2, now, now]
  );
  console.log('已插入买入/BUY, 卖出/SELL');

  // 验证结果
  const [after] = await connection.execute(
    "SELECT id, dict_label, dict_value, sort FROM data_dicts WHERE dict_type = 'trade_direction' ORDER BY sort"
  );
  console.log('迁移后 trade_direction 记录:', after);

  await connection.end();
  console.log('✅ 迁移完成');
}

main().catch(err => {
  console.error('❌ 迁移失败:', err);
  process.exit(1);
});
