// 独立执行 129 迁移：筹码分布每日快照表（chip_snapshots，含股东户数）
// 背景：db:migrate 全量重跑会因 001 初始化脚本在已存在库上失败而中止，
//       故本项目对每个增量迁移使用独立 run-XXX-migration 脚本执行。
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

async function run129Migration() {
  console.log('开始执行 129 迁移...');

  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '129AddChipSnapshots.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('129 迁移完成（chip_snapshots 表已建）');

    // 验证表结构与唯一索引
    const [cols] = await connection.execute('SHOW COLUMNS FROM chip_snapshots');
    console.log('chip_snapshots 字段数:', cols.length, '| 字段:', cols.map(c => c.Field).join(', '));

    const [idx] = await connection.execute('SHOW INDEX FROM chip_snapshots WHERE Key_name = "uk_stock_date"');
    console.log('唯一索引 uk_stock_date 存在:', idx.length > 0);
  } catch (error) {
    console.error('129 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run129Migration();