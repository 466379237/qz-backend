-- ============================================================
-- 062 新增 AI 模式表（ai_modes + ai_mode_runs）
-- 涉及表：ai_modes, ai_mode_runs
-- 用途：AI 管理菜单 - AI 模式（大模型 + Skills 调试台）
--   ai_modes     ：可复用的调试配置（名称/说明/系统提示词/绑定技能/启停）
--   ai_mode_runs ：每次调试运行记录（请求日志/返回日志/解析结果落库，可回看）
-- ============================================================

-- 1. AI 模式主表
CREATE TABLE IF NOT EXISTS ai_modes (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  mode_name VARCHAR(64) NOT NULL COMMENT '模式名称',
  description VARCHAR(255) COMMENT '说明',
  system_prompt MEDIUMTEXT COMMENT '自定义系统提示词（可空，技能内容自动追加在后）',
  skill_ids VARCHAR(255) COMMENT '绑定技能ID列表，逗号分隔（如 1,2,3）',
  enabled BOOLEAN NOT NULL DEFAULT TRUE COMMENT '是否启用',
  deleted_at DATETIME COMMENT '软删除时间',
  created_at DATETIME NOT NULL DEFAULT NOW(),
  updated_at DATETIME NOT NULL DEFAULT NOW()
);

-- 2. 调试运行记录表
CREATE TABLE IF NOT EXISTS ai_mode_runs (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  mode_id BIGINT NOT NULL COMMENT '关联 ai_modes.id',
  model_id BIGINT NOT NULL COMMENT '实际调用的大模型 id',
  model_name VARCHAR(64) NOT NULL COMMENT '模型名称冗余（列表展示用）',
  input_content TEXT NOT NULL COMMENT '测试输入内容',
  request_log MEDIUMTEXT COMMENT '拼装后的完整请求（URL/模型/messages 全文）',
  response_log MEDIUMTEXT COMMENT 'LLM 原始返回文本',
  parse_result TEXT COMMENT '解析结果 JSON 字符串',
  parse_status VARCHAR(16) NOT NULL DEFAULT 'none' COMMENT 'none|success|failed',
  status VARCHAR(16) NOT NULL DEFAULT 'success' COMMENT 'success|error',
  error_message VARCHAR(500) COMMENT '调用失败的错误信息',
  duration_ms INT COMMENT '调用耗时（毫秒）',
  created_at DATETIME NOT NULL DEFAULT NOW(),
  INDEX idx_mode_id_created (mode_id, created_at)
);
