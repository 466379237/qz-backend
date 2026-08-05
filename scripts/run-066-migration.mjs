// 独立执行 066 迁移：stock_pool 新增渠道商价格字段（调入区间/止损区间/仓位）
// 直接从环境变量读取数据库配置，避免依赖编译后的模块
// 说明：npm run db:migrate 会因 001Init.sql 既有问题（signal_sources INSERT 缺 uuid）失败，
//       故提供本脚本单独执行本次增量迁移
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

async function run066Migration() {
  console.log('开始执行 066 迁移...');

  // 从 .env 读取数据库 URL
  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '066AddChannelRangeFields.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('066 迁移完成（stock_pool 新增渠道商调入区间/止损区间/仓位字段）');

    // 验证新增列
    const [columns] = await connection.execute(
      `SELECT COLUMN_NAME, COLUMN_TYPE, COLUMN_COMMENT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_pool'
         AND COLUMN_NAME IN ('channel_buy_range', 'channel_stop_loss_range', 'channel_position')
       ORDER BY ORDINAL_POSITION`
    );
    console.log('验证结果:', columns);
  } catch (error) {
    console.error('066 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run066Migration();
