-- 定时计划AI盯盘分析：scheduled_plans 新增 ai_template 列 + scheduled_ai_runs 结果表
ALTER TABLE scheduled_plans ADD COLUMN ai_template TEXT NULL COMMENT 'AI分析规则内置提示词模板';
CREATE TABLE IF NOT EXISTS scheduled_ai_runs (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  user_id BIGINT NOT NULL,
  rule_id BIGINT NOT NULL,
  plan_date DATE NOT NULL,
  run_time VARCHAR(5),
  name VARCHAR(64) NOT NULL,
  direction VARCHAR(32),
  template TEXT,
  input TEXT,
  result TEXT,
  parse_result JSON,
  status VARCHAR(16) DEFAULT 'PENDING',
  error_message TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME,
  KEY idx_user_date (user_id, plan_date),
  KEY idx_rule (rule_id)
);