// 独立执行 070 迁移：日/本轮资金持有成本字段 + 常用配置
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

function parseSqlFile(filePath) {
  const sql = readFileSync(filePath, 'utf-8');
  return sql
    .split(';')
    .map(s => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(s => s.length > 0);
}

async function run070Migration() {
  console.log('开始执行 070 迁移...');

  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL || 'mysql://root:password@localhost:3306/stock_sms';
  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '070AddDailyHoldingCost.sql'));
    for (const stmt of statements) {
      try {
        await connection.execute(stmt);
        console.log('执行语句成功:', stmt.slice(0, 80).replace(/\s+/g, ' ') + '...');
      } catch (err) {
        // 列已存在 / 配置已存在时跳过
        if (err.message.includes('Duplicate') || err.message.includes('exists')) {
          console.warn('跳过（已存在）:', err.message);
        } else {
          throw err;
        }
      }
    }
    console.log('070 迁移完成');

    const [cols] = await connection.execute(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'holding_snapshots'
         AND COLUMN_NAME IN ('daily_holding_cost', 'round_holding_cost')`
    );
    console.log('holding_snapshots 新列:', cols);

    const [poolCols] = await connection.execute(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'stock_pool'
         AND COLUMN_NAME = 'round_holding_cost'`
    );
    console.log('stock_pool 新列:', poolCols);

    const [cfgs] = await connection.execute(
      `SELECT config_key, config_value, config_name, enabled
       FROM sys_configs WHERE config_key = 'daily_holding_cost_rate' AND deleted_at IS NULL`
    );
    console.log('配置:', cfgs);
  } catch (error) {
    console.error('070 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run070Migration();
