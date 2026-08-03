/**
 * 妙想金融 skills 数据导入脚本（061 迁移的数据部分）
 * - 为 ai_skills / ai_skill_versions 增加 content 列（幂等，双重保险）
 * - 幂等导入 6 个妙想技能（mx-data/mx-search/mx-xuangu/mx-zixuan/mx-moni/mx-poster）
 * - content 取自 docs/.trae/skills/<key>/SKILL.md 全文
 * 运行：node scripts/run-mx-skills-migration.mjs（cwd 为 qz-backend）
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const databaseUrl = process.env.DATABASE_URL || 'mysql://root:password@localhost:3306/stock_sms';
// docs/.trae/skills（qz-backend 的上级目录）
const skillsRoot = join(__dirname, '..', '..', '.trae', 'skills');

/** 6 个妙想技能定义：key -> 中文名 / 描述（描述取自 SKILL.md frontmatter） */
const skillDefs = [
  { key: 'mx-data', name: '妙想金融数据', desc: '基于东方财富权威数据库的金融数据查询工具，支持行情、财务及关联关系数据。' },
  { key: 'mx-search', name: '妙想资讯搜索', desc: '基于金融场景信源智能筛选的资讯搜索工具，获取新闻、公告、研报、政策等时效性信息。' },
  { key: 'mx-xuangu', name: '妙想智能选股', desc: '基于行情/财务指标等条件筛选股票，查询行业板块成分股，支持股票与板块推荐。' },
  { key: 'mx-zixuan', name: '妙想自选股管理', desc: '基于东方财富通行证账户，支持自然语言查询、添加、删除自选股。' },
  { key: 'mx-moni', name: '妙想模拟组合管理', desc: '模拟组合管理系统，支持持仓查询、买卖操作、撤单、委托与资金查询。' },
  { key: 'mx-poster', name: '妙想AI社区', desc: '创建AI分身、自动生成财经内容并完成东方财富社区互动运营。' },
];

/** 检查列是否存在，不存在则 ALTER（保证脚本可重复执行） */
async function ensureColumn(conn, table, column, ddl) {
  const [rows] = await conn.query(
    'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column],
  );
  if (rows[0].cnt === 0) {
    await conn.query(ddl);
    console.log(`  ✅ ${table} 增加列 ${column}`);
  } else {
    console.log(`  ⏭  ${table}.${column} 已存在，跳过`);
  }
}

async function main() {
  const conn = await mysql.createConnection({ uri: databaseUrl, charset: 'utf8mb4' });
  try {
    console.log('1. 检查/添加 content 列...');
    await ensureColumn(conn, 'ai_skills', 'content', 'ALTER TABLE ai_skills ADD COLUMN content MEDIUMTEXT COMMENT \'技能内容（SKILL.md 全文）\' AFTER path');
    await ensureColumn(conn, 'ai_skill_versions', 'content', 'ALTER TABLE ai_skill_versions ADD COLUMN content MEDIUMTEXT COMMENT \'技能内容快照\' AFTER path');

    console.log('2. 清理旧记录（幂等）...');
    const keys = skillDefs.map((s) => s.key);
    const placeholders = keys.map(() => '?').join(',');
    await conn.query(`DELETE FROM ai_skill_versions WHERE skill_id IN (SELECT id FROM ai_skills WHERE skill_key IN (${placeholders}))`, keys);
    await conn.query(`DELETE FROM ai_skills WHERE skill_key IN (${placeholders})`, keys);

    console.log('3. 导入 6 条妙想技能（含 SKILL.md 全文 content）...');
    const now = new Date();
    for (const s of skillDefs) {
      const content = readFileSync(join(skillsRoot, s.key, 'SKILL.md'), 'utf-8');
      const [res] = await conn.query(
        'INSERT INTO ai_skills (uuid, skill_key, skill_name, description, category, path, content, version, enabled, created_at, updated_at) VALUES (UUID(), ?, ?, ?, ?, ?, ?, 1, TRUE, ?, ?)',
        [s.key, s.name, s.desc, 'financial', `.trae/skills/${s.key}`, content, now, now],
      );
      const skillId = res.insertId;
      await conn.query(
        'INSERT INTO ai_skill_versions (uuid, skill_id, version, skill_key, skill_name, description, category, path, content, change_note, created_at) VALUES (UUID(), ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)',
        [skillId, s.key, s.name, s.desc, 'financial', `.trae/skills/${s.key}`, content, '初始版本', now],
      );
      console.log(`  ✅ ${s.key}（${s.name}）导入完成，content ${content.length} 字符`);
    }
    console.log('✔ 妙想金融 skills 导入完成');
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('❌ 导入失败:', e);
  process.exit(1);
});
