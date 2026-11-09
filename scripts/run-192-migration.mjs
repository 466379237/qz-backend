// 独立执行 192 迁移：补齐工作流 LLM 节点缺失的智能体配置行（event / watchlist / weekly）
// 背景：db:migrate 全量重跑会因 001 初始化脚本在已存在库上失败而中止，
//       故本项目对增量迁移使用独立 run-XXX-migration 脚本执行。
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
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);
}

async function run192Migration() {
  console.log('开始执行 192 迁移...');

  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '192RepairWorkflowAiModeConfigs.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('192 迁移完成（补齐 event/watchlist/weekly 智能体配置行）');

    // 验证 6 个配置键均已存在
    const [rows] = await connection.execute(
      `SELECT config_key, config_value FROM sys_configs
       WHERE deleted_at IS NULL
         AND config_key IN (
           'event_ai_mode_id', 'event_ai_model_id',
           'watchlist_purchase_ai_mode_id', 'watchlist_purchase_ai_model_id',
           'weekly_analysis_ai_mode_id', 'weekly_analysis_ai_model_id'
         )
       ORDER BY config_key`,
    );
    console.log('验证配置键:', rows);
  } catch (error) {
    console.error('192 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run192Migration();
