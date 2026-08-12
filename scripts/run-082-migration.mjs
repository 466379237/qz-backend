/**
 * 执行 082 关注事件表 + AI 配置键迁移
 * 运行：node scripts/run-082-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(join(__dirname, '..', 'migrations', '082AddInvestmentEvents.sql'), 'utf8');
const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';

const conn = await mysql.createConnection({
  uri: databaseUrl,
  multipleStatements: true,
});

try {
  const statements = sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    try {
      await conn.query(stmt);
    } catch (err) {
      if (err?.errno === 1060 || err?.code === 'ER_DUP_FIELDNAME') {
        console.warn('跳过已存在字段:', err.message);
        continue;
      }
      throw err;
    }
  }

  const [tables] = await conn.query(
    `SELECT TABLE_NAME FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'investment_events'`,
  );
  const [cfgs] = await conn.query(
    `SELECT config_key, config_name
     FROM sys_configs
     WHERE config_key IN ('event_ai_mode_id', 'event_ai_model_id') AND deleted_at IS NULL`,
  );
  console.log('investment_events 表:', JSON.stringify(tables, null, 2));
  console.log('配置键:', JSON.stringify(cfgs, null, 2));
  console.log('✔ 082 迁移完成');
} finally {
  await conn.end();
}
