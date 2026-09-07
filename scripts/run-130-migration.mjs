// 独立执行 130 迁移：周分析汇总结果表（weekly_analysis_runs）
// 背景：db:migrate 全量重跑会因 001 初始化脚本在已存在库上失败而中止，
//       故本项目对每个增量迁移使用独立 run-XXX-migration 脚本执行。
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

async function run130Migration() {
  console.log('开始执行 130 迁移...');

  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '130AddWeeklyAnalysisRuns.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('130 迁移完成（weekly_analysis_runs 表已建）');

    const [cols] = await connection.execute('SHOW COLUMNS FROM weekly_analysis_runs');
    console.log('weekly_analysis_runs 字段数:', cols.length, '| 字段:', cols.map(c => c.Field).join(', '));
  } catch (error) {
    console.error('130 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run130Migration();
