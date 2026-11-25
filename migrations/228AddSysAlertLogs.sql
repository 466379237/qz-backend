-- ============================================================
-- 迁移 228: 系统告警记录表
--   用途：行情工作流触发日级 LLM 配额上限（QUOTA_DAILY_EXCEEDED）等
--         关键异常时落一条告警，供「AI 执行监控」页展示与运维排查。
--   口径：
--     1) 按 dedupe_key 唯一去重，键为「告警类型 + 工作流 + 错误码 + 10 分钟时间桶」，
--        避免行情高频轮询把告警表刷爆；
--     2) 幂等：CREATE TABLE IF NOT EXISTS。
-- ============================================================

CREATE TABLE IF NOT EXISTS sys_alert_logs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid CHAR(36) NOT NULL,
  alert_type VARCHAR(48) NOT NULL COMMENT '告警类型，如 WORKFLOW_QUOTA_EXCEEDED',
  level VARCHAR(16) NOT NULL DEFAULT 'WARNING' COMMENT 'INFO/WARNING/CRITICAL',
  source VARCHAR(64) NOT NULL DEFAULT '' COMMENT '来源模块',
  workflow_key VARCHAR(64) NULL COMMENT '关联工作流',
  run_id BIGINT NULL COMMENT '关联执行记录',
  error_code VARCHAR(64) NULL COMMENT '细分错误码',
  message VARCHAR(500) NOT NULL,
  dedupe_key VARCHAR(128) NOT NULL COMMENT '去重键（类型+工作流+错误码+时间桶）',
  occurred_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_sal_dedupe (dedupe_key),
  KEY idx_sal_occurred (occurred_at),
  KEY idx_sal_type (alert_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='系统告警记录';
