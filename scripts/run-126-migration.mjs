// 独立执行 126 迁移：股票 AI 模式（复盘/测评共用）切换为「多角色持仓分析（多头空头行业成交量）」id=4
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

async function run126Migration() {
  console.log('开始执行 126 迁移...');

  const databaseUrl = process.env.DATABASE_URL || process.env.DB_URL;
  if (!databaseUrl) {
    console.error('未找到 DATABASE_URL 或 DB_URL 环境变量');
    process.exit(1);
  }

  const connection = await mysql.createConnection(databaseUrl);
  console.log('已连接到数据库');

  try {
    const statements = parseSqlFile(join(__dirname, '..', 'migrations', '126SetStockAiModeToHoldingAnalysis.sql'));
    for (const stmt of statements) {
      await connection.execute(stmt);
      console.log('执行语句成功');
    }
    console.log('126 迁移完成（stock_ai_mode_id -> 多角色持仓分析 id=4）');

    // 验证结果
    const [cfgRows] = await connection.execute(
      "SELECT config_key, config_value FROM sys_configs WHERE config_key = 'stock_ai_mode_id' AND deleted_at IS NULL"
    );
    console.log('验证 stock_ai_mode_id:', cfgRows);

    const [modeRows] = await connection.execute(
      "SELECT id, mode_name, enabled FROM ai_modes WHERE id = 4 AND deleted_at IS NULL"
    );
    console.log('验证 ai_modes.id=4:', modeRows);
  } catch (error) {
    console.error('126 迁移失败:', error.message);
    process.exit(1);
  } finally {
    await connection.end();
  }
}

run126Migration();
