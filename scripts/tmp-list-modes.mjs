// 临时查询：列出含「（白话」示例占位的多Agent模式（验证后删除）
import 'dotenv/config';
import mysql from 'mysql2/promise';

const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL });
const [rows] = await conn.execute(
  "SELECT id, mode_name, run_mode, enabled, LOCATE('（白话', system_prompt) AS has_baihua, LOCATE('防复刻', system_prompt) AS hardened FROM ai_modes WHERE deleted_at IS NULL ORDER BY id",
);
for (const r of rows) {
  console.log(`id=${r.id} ${r.mode_name} run_mode=${r.run_mode} enabled=${r.enabled} 白话示例=${r.has_baihua > 0 ? 'Y' : '-'} 已加固=${r.hardened > 0 ? 'Y' : '-'}`);
}
await conn.end();
