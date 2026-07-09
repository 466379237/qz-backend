/**
 * 修复 holding_snapshots 表中 snapshot_date 的值
 * 将之前从 batch_id 提取的本地时间（yyyyMMddHHmmss）减去8小时转为 UTC 存储
 * 因为 mysql2 连接默认将 DATETIME 视为 UTC 时间
 */
import mysql from 'mysql2/promise';

const DB_CONFIG = {
  host: '47.97.113.25',
  port: 3306,
  user: 'stock_user',
  password: 'StockSms2024!',
  database: 'stock_sms',
  charset: 'utf8mb4',
};

async function main() {
  const conn = await mysql.createConnection(DB_CONFIG);

  // 1. 查看更新前的数据
  const [before] = await conn.execute(
    `SELECT batch_id, snapshot_date FROM holding_snapshots ORDER BY id DESC LIMIT 10`
  );
  console.log('修正前的数据:');
  console.table(before);

  // 2. 将本地时间转为 UTC（减去8小时）
  // 之前使用 STR_TO_DATE(batch_id, '%Y%m%d%H%i%s') 得到的是本地时间，
  // 但 mysql2 以 UTC 读取，所以需要将存储值转为 UTC
  const [result] = await conn.execute(
    `UPDATE holding_snapshots 
     SET snapshot_date = DATE_SUB(STR_TO_DATE(batch_id, '%Y%m%d%H%i%s'), INTERVAL 8 HOUR) 
     WHERE batch_id IS NOT NULL AND batch_id != ''`
  );
  console.log(`\n修正完成，影响行数: ${result.affectedRows}`);

  // 3. 查看修正后的数据
  const [after] = await conn.execute(
    `SELECT batch_id, snapshot_date FROM holding_snapshots ORDER BY id DESC LIMIT 10`
  );
  console.log('\n修正后的数据:');
  console.table(after);

  await conn.end();
}

main().catch(console.error);
