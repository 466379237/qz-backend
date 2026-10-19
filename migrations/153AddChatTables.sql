-- ============================================================
-- 迁移脚本 153: 聊天窗口（chat_conversations + chat_messages）
-- 功能：
--   1. chat_conversations —— 每个用户的多轮会话（可绑定一只股票）
--   2. chat_messages      —— 会话内的消息（user / assistant），含本次注入的上下文摘要与用量
-- 幂等性：
--   - 两表均使用 CREATE TABLE IF NOT EXISTS，重复执行安全
--   - 配置项用 INSERT ... ON DUPLICATE KEY UPDATE 保证不重复
-- ============================================================

-- 1. 聊天会话表
CREATE TABLE IF NOT EXISTS chat_conversations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL COMMENT '唯一标识',
  user_id BIGINT NOT NULL COMMENT '所属用户ID（会话隔离）',
  title VARCHAR(128) NOT NULL DEFAULT '新对话' COMMENT '会话标题（取首条提问前20字）',
  stock_code VARCHAR(16) NULL COMMENT '绑定标的代码（可空=不绑定）',
  stock_name VARCHAR(64) NULL COMMENT '绑定标的名称',
  message_count INT NOT NULL DEFAULT 0 COMMENT '消息条数（含用户与助手）',
  last_message_at DATETIME NULL COMMENT '最后一条消息时间（列表排序用）',
  deleted_at DATETIME NULL COMMENT '软删除时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_chat_conv_uuid (uuid),
  KEY idx_chat_conv_user (user_id, last_message_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 聊天会话';

-- 2. 聊天消息表
CREATE TABLE IF NOT EXISTS chat_messages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL COMMENT '唯一标识',
  conversation_id BIGINT NOT NULL COMMENT '关联 chat_conversations.id',
  user_id BIGINT NOT NULL COMMENT '所属用户ID（冗余，便于直接查）',
  role VARCHAR(16) NOT NULL COMMENT '角色：user/assistant/system',
  content MEDIUMTEXT NOT NULL COMMENT '消息正文（Markdown）',
  status VARCHAR(16) NOT NULL DEFAULT 'success' COMMENT '状态：streaming/success/error/aborted',
  context_json MEDIUMTEXT NULL COMMENT '本次注入给模型的上下文摘要（供事后核查，证明数据来源）',
  mode_id BIGINT NULL COMMENT '本次使用的智能体ID（ai_modes.id）',
  mode_name VARCHAR(64) NULL COMMENT '智能体名称（冗余）',
  model_id BIGINT NULL COMMENT '本次使用的大模型ID',
  model_name VARCHAR(64) NULL COMMENT '大模型名称（冗余）',
  prompt_tokens INT NULL COMMENT '输入 tokens',
  completion_tokens INT NULL COMMENT '输出 tokens',
  cost_yuan DECIMAL(10,6) NULL COMMENT '估算成本（元）',
  duration_ms INT NULL COMMENT '耗时（毫秒）',
  error_message VARCHAR(500) NULL COMMENT '失败原因',
  feedback TINYINT NOT NULL DEFAULT 0 COMMENT '反馈：1赞/-1踩/0未评价',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_chat_msg_uuid (uuid),
  KEY idx_chat_msg_conv (conversation_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 聊天消息';

-- 3. 常用设置：聊天智能体 / 聊天大模型（空值表示未配置，聊天回退到股票智能体）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'chat_ai_mode_id', '', '聊天智能体', 'ai', '聊天窗口用哪个智能体回答；空则回退到股票智能体', 1, NOW(), NOW()),
  (UUID(), 'chat_ai_model_id', '', '聊天AI模型', 'ai', '聊天窗口用哪个大模型；空则跟随智能体或全局默认', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE updated_at = NOW();
