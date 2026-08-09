/**
 * 执行 077 股票AI共用模式配置迁移
 * 运行：node scripts/run-077-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(join(__dirname, '..', 'migrations', '077AddStockAiModeConfig.sql'), 'utf8');
const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@127.0.0.1:3306/stock_sms';

const conn = await mysql.createConnection({
  uri: databaseUrl,
  multipleStatements: true,
});

try {
  await conn.query(sql);
  const [rows] = await conn.query(
    `SELECT config_key, config_value, config_name, config_group, enabled
     FROM sys_configs
     WHERE config_key = 'stock_ai_mode_id' AND deleted_at IS NULL`,
  );
  console.log('config:', JSON.stringify(rows, null, 2));
  console.log('✔ 077 迁移完成');
} finally {
  await conn.end();
}
