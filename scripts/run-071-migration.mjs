/**
 * 执行 071 复盘 AI 模式配置迁移
 */
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(join(__dirname, '..', 'migrations', '071AddReviewAiModeConfig.sql'), 'utf8');

const conn = await mysql.createConnection({
  host: '127.0.0.1',
  user: 'root',
  password: 'password',
  database: 'stock_sms',
  multipleStatements: true,
});

try {
  await conn.query(sql);
  const [rows] = await conn.query(
    `SELECT config_key, config_value, config_name, config_group, enabled
     FROM sys_configs WHERE config_key = 'review_ai_mode_id' AND deleted_at IS NULL`,
  );
  const [modes] = await conn.query(
    `SELECT id, mode_name, enabled FROM ai_modes WHERE deleted_at IS NULL`,
  );
  console.log('config:', JSON.stringify(rows, null, 2));
  console.log('modes:', JSON.stringify(modes, null, 2));
} finally {
  await conn.end();
}
