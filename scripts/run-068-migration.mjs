// 独立执行 068 迁移：业务表增加 user_id 隔离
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

async function run068Migration() {
  console.log('开始执行 068 迁移（user_id 隔离）...');

  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    // 幂等：若 stock_pool 已有 user_id 则跳过
    const [cols] = await connection.execute(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stock_pool' AND COLUMN_NAME = 'user_id'`
    );
    if (Array.isArray(cols) && cols.length > 0) {
      console.log('stock_pool.user_id 已存在，跳过 068 迁移');
      return;
    }

    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '068AddUserIdIsolation.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功:', stmt.slice(0, 80).replace(/\s+/g, ' ') + '...');
    }
    console.log('068 迁移完成');

    const [rows] = await connection.execute(
      `SELECT 'stock_pool' AS t, COUNT(*) AS cnt, COUNT(DISTINCT user_id) AS users FROM stock_pool
       UNION ALL SELECT 'holding_snapshots', COUNT(*), COUNT(DISTINCT user_id) FROM holding_snapshots
       UNION ALL SELECT 'weekly_plans', COUNT(*), COUNT(DISTINCT user_id) FROM weekly_plans`
    );
    console.log('验证结果:', rows);
  } catch (error) {
    console.error('068 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run068Migration();
