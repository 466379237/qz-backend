/**
 * 南方基金 ETFirst skill 数据导入脚本
 * - 幂等导入 etfirst 技能（删除旧记录后重建）
 * - content 取自 docs/.trae/skills/etfirst/SKILL.md 全文
 * 运行：node scripts/run-etfirst-skill-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms';
const skillsRoot = join(__dirname, '..', '..', '.trae', 'skills');

const skillDef = {
  key: 'etfirst',
  name: '南方基金ETFirst',
  desc: '通过命令行调用「首趋E指」小程序的指数、ETF和场外产品数据查询接口。支持指数/ETF/场外基金列表、指数详情、ETF 详情、场外详情等聚合查询。',
  category: 'financial',
  path: '.trae/skills/etfirst',
};

async function main() {
  const contentPath = join(skillsRoot, skillDef.key, 'SKILL.md');
  const content = readFileSync(contentPath, 'utf-8');
  const conn = await mysql.createConnection({ uri: databaseUrl, charset: 'utf8mb4' });
  try {
    console.log('1. 清理旧 etfirst 记录（幂等）...');
    await conn.query(
      'DELETE FROM ai_skill_versions WHERE skill_id IN (SELECT id FROM ai_skills WHERE skill_key = ?)',
      [skillDef.key],
    );
    await conn.query('DELETE FROM ai_skills WHERE skill_key = ?', [skillDef.key]);

    console.log('2. 导入 etfirst 技能（含 SKILL.md 全文 content）...');
    const now = new Date();
    const [res] = await conn.query(
      'INSERT INTO ai_skills (uuid, skill_key, skill_name, description, category, path, content, version, enabled, created_at, updated_at) VALUES (UUID(), ?, ?, ?, ?, ?, ?, 1, TRUE, ?, ?)',
      [skillDef.key, skillDef.name, skillDef.desc, skillDef.category, skillDef.path, content, now, now],
    );
    const skillId = res.insertId;
    await conn.query(
      'INSERT INTO ai_skill_versions (uuid, skill_id, version, skill_key, skill_name, description, category, path, content, change_note, created_at) VALUES (UUID(), ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)',
      [skillId, skillDef.key, skillDef.name, skillDef.desc, skillDef.category, skillDef.path, content, '初始版本（ETFirst 0.2.3）', now],
    );
    console.log(`  ✅ ${skillDef.key}（${skillDef.name}）导入完成，id=${skillId}，content ${content.length} 字符，enabled=true`);
    console.log('✔ ETFirst skill 导入完成');
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('❌ 导入失败:', e);
  process.exit(1);
});
