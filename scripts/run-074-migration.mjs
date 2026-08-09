/**
 * 执行 074 热点风向 AI 模式/模型配置迁移
 * 运行：node scripts/run-074-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sql = fs.readFileSync(join(__dirname, '..', 'migrations', '074AddHotspotAiConfig.sql'), 'utf8');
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
     WHERE config_key IN ('hotspot_ai_mode_id', 'hotspot_ai_model_id') AND deleted_at IS NULL`,
  );
  const [modes] = await conn.query(
    `SELECT id, mode_name, skill_ids, enabled FROM ai_modes
     WHERE mode_name = '热点风向查询' AND deleted_at IS NULL`,
  );
  console.log('config:', JSON.stringify(rows, null, 2));
  console.log('hotspot mode:', JSON.stringify(modes, null, 2));
  console.log('✔ 074 迁移完成');
} finally {
  await conn.end();
}
