// 独立执行 067 迁移：新增股票方案数据字典（盈利/亏本两套）
// 直接从环境变量读取数据库配置，避免依赖编译后的模块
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

async function run067Migration() {
  console.log('开始执行 067 迁移...');

  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '067AddStockPlanDict.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('067 迁移完成（股票方案：stock_plan_profit / stock_plan_loss）');

    // 验证字典项
    const [rows] = await connection.execute(
      `SELECT dict_key, dict_row_type, dict_label, dict_value, sort
       FROM data_dicts
       WHERE dict_key IN ('stock_plan_profit', 'stock_plan_loss')
         AND (deleted_at IS NULL OR deleted_at = '1970-01-01 00:00:00')
       ORDER BY dict_key, sort`
    );
    console.log('验证结果:', rows);
  } catch (error) {
    console.error('067 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run067Migration();
