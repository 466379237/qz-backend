// 独立执行 052 迁移：新增多天计划支持字段（group_id / plan_end_date）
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

async function run052Migration() {
  console.log('开始执行 052 迁移...');

  // 从 .env 读取数据库 URL
  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '052AddMultiDayPlanFields.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('052 迁移完成（新增 group_id / plan_end_date 字段及索引）');

    // 验证字段创建结果
    const [columns] = await connection.execute(
      "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_COMMENT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'weekly_plans' AND COLUMN_NAME IN ('group_id', 'plan_end_date')"
    );
    console.log('字段验证:', columns);

    // 验证索引创建结果
    const [indexes] = await connection.execute(
      "SELECT INDEX_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_NAME = 'weekly_plans' AND INDEX_NAME = 'idx_weekly_plans_group_id'"
    );
    console.log('索引验证:', indexes);
  } catch (error) {
    console.error('052 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run052Migration();
