-- ============================================================
-- 059 新增 AI 技能管理表（ai_skills + ai_skill_versions）
-- 涉及表：ai_skills, ai_skill_versions, sys_configs
-- 用途：AI 管理菜单 - skills 管理（含版本管理）+ AI 设置（ai 分组配置）
-- ============================================================

-- 1. AI 技能主表
CREATE TABLE IF NOT EXISTS ai_skills (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  skill_key VARCHAR(64) NOT NULL UNIQUE COMMENT '技能标识（如 qz-planner）',
  skill_name VARCHAR(64) NOT NULL COMMENT '技能名称（中文）',
  description VARCHAR(255) COMMENT '技能描述',
  category VARCHAR(32) NOT NULL DEFAULT 'general' COMMENT '技能分类',
  path VARCHAR(255) COMMENT '技能文件路径',
  version INT NOT NULL DEFAULT 1 COMMENT '当前版本号',
  enabled BOOLEAN NOT NULL DEFAULT TRUE COMMENT '是否启用',
  deleted_at DATETIME COMMENT '软删除时间',
  created_at DATETIME NOT NULL DEFAULT NOW(),
  updated_at DATETIME NOT NULL DEFAULT NOW()
);

-- 2. AI 技能版本表（独立快照，永久保留）
CREATE TABLE IF NOT EXISTS ai_skill_versions (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  skill_id BIGINT NOT NULL COMMENT '关联 ai_skills.id',
  version INT NOT NULL COMMENT '版本号',
  skill_key VARCHAR(64) NOT NULL,
  skill_name VARCHAR(64) NOT NULL,
  description VARCHAR(255),
  category VARCHAR(32) NOT NULL,
  path VARCHAR(255),
  change_note VARCHAR(255) COMMENT '变更说明（如「回滚自 v2」）',
  created_at DATETIME NOT NULL DEFAULT NOW(),
  INDEX idx_skill_id_version (skill_id, version)
);

-- 3. 预置 AI 分组系统配置（AI 设置页）
DELETE FROM sys_configs WHERE config_group = 'ai';
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at) VALUES
  (UUID(), 'llm_api_url', 'https://api.deepseek.com/v1/chat/completions', '模型接口地址', 'ai', '大模型 API 地址（OpenAI 兼容格式）', 1, NOW(), NOW()),
  (UUID(), 'llm_api_key', '', '模型 API Key', 'ai', '大模型 API Key（保存后请妥善保管）', 1, NOW(), NOW()),
  (UUID(), 'llm_model', 'deepseek-chat', '模型名称', 'ai', '大模型名称，如 deepseek-chat', 1, NOW(), NOW()),
  (UUID(), 'llm_timeout', '10000', '请求超时(ms)', 'ai', '大模型接口调用超时时间（毫秒）', 1, NOW(), NOW());

-- 4. 预置示例 skills（主表 version=1，并写入 v1 版本快照）
DELETE FROM ai_skill_versions;
DELETE FROM ai_skills;
INSERT INTO ai_skills (uuid, skill_key, skill_name, description, category, path, version, enabled, created_at, updated_at) VALUES
  (UUID(), 'qz-planner', '开发计划生成器', '为 QZ 股票短信智能分析系统生成结构化、可执行的开发计划', 'planning', '.trae/skills/qz-planner', 1, TRUE, NOW(), NOW()),
  (UUID(), 'qz-reference-web', 'Web 前端项目参考', 'QZ 前端项目（qz-web）组件参考：路由、页面、API 模块、Pinia 状态、设计规范', 'reference', '.trae/skills/qz-reference-web', 1, TRUE, NOW(), NOW()),
  (UUID(), 'qz-reference-backend', '后端项目参考', 'QZ 后端项目（qz-backend）组件参考：API 端点、数据库 Schema、服务层、错误码', 'reference', '.trae/skills/qz-reference-backend', 1, TRUE, NOW(), NOW()),
  (UUID(), 'qz-dev-workflow', '四角色协作开发流程', '需求师 → 开发工程师 → 测试工程师，由领航者协调全流程的协作开发工作流', 'workflow', '.trae/skills/qz-dev-workflow', 1, TRUE, NOW(), NOW()),
  (UUID(), 'qz-base-components', '基础组件库参考', 'QZ 基础组件库使用指南（BaseCard/BaseForm/BaseTable/SearchBar/ListPage/EditDialog）', 'reference', '.trae/skills/qz-base-components', 1, TRUE, NOW(), NOW());

INSERT INTO ai_skill_versions (uuid, skill_id, version, skill_key, skill_name, description, category, path, change_note, created_at)
SELECT UUID(), id, version, skill_key, skill_name, description, category, path, '初始版本', NOW() FROM ai_skills;
