-- ============================================================
-- 迁移 255: 大模型调用日志表 llm_call_logs
--   场景：要求「所有调用大模型的地方都留存调用日志，保留 7 天，超过自动销毁」。
--   每次真实 HTTP 模型调用（智能体/工作流、短信解析、模型连通性测试、聊天、
--   截图视觉识别、RAG Embedding）各写 1 行；成功/失败/取消都记录。
--   保留期由代码常量 LLM_CALL_LOG_RETENTION_DAYS=7 控制，
--   由调度任务 llm-call-log-cleanup 每 6 小时分批删除超期行。
--   request_json / response_json 落库前统一脱敏并截断（不落 API Key、不落图片 base64）。
--   幂等：CREATE TABLE IF NOT EXISTS。
-- ============================================================

CREATE TABLE IF NOT EXISTS llm_call_logs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  user_id BIGINT NULL COMMENT '调用发起用户（拿不到时为空）',
  scene VARCHAR(64) NOT NULL COMMENT '场景：AI_MODE / AI_PARSER / MODEL_TEST / CHAT / CHAT_ORCH / VISION / RAG_EMBED',
  request_type VARCHAR(16) NOT NULL DEFAULT 'CHAT' COMMENT 'CHAT / EMBEDDING',
  model VARCHAR(128) NOT NULL DEFAULT '' COMMENT '模型名',
  api_url VARCHAR(512) NOT NULL DEFAULT '' COMMENT '请求地址',
  status VARCHAR(16) NOT NULL COMMENT 'SUCCESS / FAILED / CANCELLED',
  http_status INT NULL COMMENT 'HTTP 状态码（网络错误为空）',
  duration_ms INT NULL COMMENT '耗时（毫秒）',
  prompt_tokens INT NULL,
  completion_tokens INT NULL,
  total_tokens INT NULL,
  request_json MEDIUMTEXT NULL COMMENT '请求体（脱敏+截断）',
  response_json MEDIUMTEXT NULL COMMENT '响应内容（脱敏+截断）',
  error_message VARCHAR(1024) NULL COMMENT '失败原因（截断）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_llm_call_logs_uuid (uuid),
  KEY idx_llm_call_logs_created_at (created_at),
  KEY idx_llm_call_logs_scene_created (scene, created_at),
  KEY idx_llm_call_logs_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='大模型调用日志（保留7天，超期自动删除）';
