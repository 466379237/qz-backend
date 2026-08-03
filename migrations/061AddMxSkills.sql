-- ============================================================
-- 061 妙想金融 skills 内容入库支持（ai_skills / ai_skill_versions 新增 content 列）
-- 涉及表：ai_skills, ai_skill_versions
-- 用途：AI 技能管理 - 妙想金融 skills（mx-data/mx-search/mx-xuangu/mx-zixuan/mx-moni/mx-poster）
--       SKILL.md 全文入库，供 AI 评估（Skill-as-Prompt）读取，云端部署不依赖本地磁盘文件。
-- 说明：本文件仅负责加列（幂等）；6 条技能数据由 scripts/run-mx-skills-migration.mjs
--       参数化导入（content 为 SKILL.md 全文，避免长文本转义与分号解析问题）。
-- ============================================================

-- 1. ai_skills 增加 content 列（MEDIUMTEXT，存 SKILL.md 全文）
SET @col_exists := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ai_skills' AND COLUMN_NAME = 'content');
SET @ddl := IF(@col_exists = 0, 'ALTER TABLE ai_skills ADD COLUMN content MEDIUMTEXT COMMENT ''技能内容（SKILL.md 全文）'' AFTER path', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 2. ai_skill_versions 增加 content 列（版本快照携带内容，回滚可恢复）
SET @col_exists := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ai_skill_versions' AND COLUMN_NAME = 'content');
SET @ddl := IF(@col_exists = 0, 'ALTER TABLE ai_skill_versions ADD COLUMN content MEDIUMTEXT COMMENT ''技能内容快照'' AFTER path', 'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
