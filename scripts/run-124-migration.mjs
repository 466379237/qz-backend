// 独立执行 124 迁移：内置 MACD战法播种 + 契约播种 + 评估条件字典（strategy_macd）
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

async function run124Migration() {
  console.log('开始执行 124 迁移...');

  // 从 .env 读取数据库 URL
  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '124AddMacdStrategy.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('124 迁移完成（内置 MACD战法播种 + 契约 + 评估条件字典 strategy_macd）');

    // 验证插入结果
    const [strategyRows] = await connection.execute(
      "SELECT user_id, strategy_key, strategy_name, enabled, sort, input_fields IS NOT NULL AS has_contract FROM strategies WHERE strategy_key = 'macd' AND deleted_at IS NULL ORDER BY user_id LIMIT 5"
    );
    console.log('验证 strategies.macd:', strategyRows);

    const [dictRows] = await connection.execute(
      "SELECT id, dict_label, dict_value, sort, enabled FROM data_dicts WHERE dict_key = 'assessment_condition' AND dict_value = 'strategy_macd'"
    );
    console.log('验证 assessment_condition.strategy_macd:', dictRows);
  } catch (error) {
    console.error('124 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run124Migration();