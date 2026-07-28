// 独立执行 051 迁移：新增"来自渠道商"评估条件字典项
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

async function run051Migration() {
  console.log('开始执行 051 迁移...');

  // 从 .env 读取数据库 URL
  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '051AddChannelSourceAssessment.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('051 迁移完成（新增"来自渠道商"评估条件）');

    // 验证插入结果
    const [rows] = await connection.execute(
      "SELECT id, dict_label, dict_value, sort, enabled FROM data_dicts WHERE dict_key = 'assessment_condition' AND dict_value = 'from_channel'"
    );
    console.log('验证结果:', rows);
  } catch (error) {
    console.error('051 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run051Migration();
