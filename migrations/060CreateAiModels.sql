-- ============================================================
-- 060 新增 AI 大模型配置表（ai_models）
-- 涉及表：ai_models, sys_configs
-- 用途：AI 设置 - 大模型管理（支持配置多个大模型 + 默认模型）
-- 说明：迁移现有 sys_configs ai 分组 llm_* 配置为一条默认模型
-- ============================================================

-- 1. AI 大模型表
CREATE TABLE IF NOT EXISTS ai_models (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  model_name VARCHAR(64) NOT NULL COMMENT '模型显示名称（如 DeepSeek）',
  api_url VARCHAR(255) NOT NULL COMMENT 'OpenAI 兼容接口地址',
  api_key VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'API Key（明文存储，前端掩码展示）',
  model VARCHAR(64) NOT NULL COMMENT '模型标识（如 deepseek-chat）',
  timeout INT NOT NULL DEFAULT 10000 COMMENT '请求超时（毫秒）',
  remark VARCHAR(255) COMMENT '备注',
  enabled BOOLEAN NOT NULL DEFAULT TRUE COMMENT '是否启用',
  is_default BOOLEAN NOT NULL DEFAULT FALSE COMMENT '是否默认模型（至多一个）',
  deleted_at DATETIME COMMENT '软删除时间',
  created_at DATETIME NOT NULL DEFAULT NOW(),
  updated_at DATETIME NOT NULL DEFAULT NOW()
);

-- 2. 从 sys_configs ai 分组迁移现有 llm_* 配置为一条默认模型（有数据才迁移）
INSERT INTO ai_models (uuid, model_name, api_url, api_key, model, timeout, enabled, is_default, created_at, updated_at)
SELECT UUID(), '默认模型',
  COALESCE((SELECT config_value FROM sys_configs WHERE config_key='llm_api_url'   AND config_group='ai' AND deleted_at IS NULL LIMIT 1), 'https://api.deepseek.com/v1/chat/completions'),
  COALESCE((SELECT config_value FROM sys_configs WHERE config_key='llm_api_key'   AND config_group='ai' AND deleted_at IS NULL LIMIT 1), ''),
  COALESCE((SELECT config_value FROM sys_configs WHERE config_key='llm_model'     AND config_group='ai' AND deleted_at IS NULL LIMIT 1), 'deepseek-chat'),
  CAST(COALESCE((SELECT config_value FROM sys_configs WHERE config_key='llm_timeout' AND config_group='ai' AND deleted_at IS NULL LIMIT 1), '10000') AS UNSIGNED),
  TRUE, TRUE, NOW(), NOW()
WHERE EXISTS (SELECT 1 FROM sys_configs WHERE config_group='ai' AND deleted_at IS NULL LIMIT 1);
