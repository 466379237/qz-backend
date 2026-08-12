-- 082 关注事件表 + AI 配置键

CREATE TABLE IF NOT EXISTS investment_events (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  user_id BIGINT NOT NULL,
  title VARCHAR(200) NOT NULL,
  content TEXT NULL,
  occurred_at DATETIME NOT NULL,
  followed_at DATETIME NOT NULL,
  level ENUM('HIGH', 'MEDIUM', 'LOW') NOT NULL DEFAULT 'MEDIUM',
  status ENUM('FOLLOWING', 'URGENT', 'IGNORED', 'DEFERRED') NOT NULL DEFAULT 'FOLLOWING',
  ai_eval_status ENUM('PENDING', 'AI_RUNNING', 'AI_DONE', 'AI_ERROR') NOT NULL DEFAULT 'PENDING',
  ai_suggest VARCHAR(500) NULL,
  ai_raw MEDIUMTEXT NULL,
  evaluated_at DATETIME NULL,
  note TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by VARCHAR(50) NULL,
  INDEX idx_investment_events_user (user_id),
  INDEX idx_investment_events_followed (followed_at),
  INDEX idx_investment_events_status (status),
  INDEX idx_investment_events_ai_eval (ai_eval_status)
);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'event_ai_mode_id', '', '关注事件AI模式', 'ai', '投资意向-关注事件影响分析选用的 AI 模式（ai_modes.id）', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'event_ai_mode_id' AND deleted_at IS NULL
);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'event_ai_model_id', '', '关注事件AI模型', 'ai', '投资意向-关注事件影响分析选用的大模型（ai_models.id；空=全局默认）', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'event_ai_model_id' AND deleted_at IS NULL
);
