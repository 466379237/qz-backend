-- 173: 写节点账本 ai_workflow_write_ledger（M2 写副作用能力）
-- 作用：行级写幂等。同一 run 的写节点在重跑 / 重试 / resume 时，
--       (run_id, node_key, write_key) 唯一键命中即跳过该行，业务表不会重复写。
-- 约束：账本行必须与业务写入在同一个事务里提交，否则会出现「账本占位但数据未落库」的永久漏写。
-- 幂等：CREATE TABLE IF NOT EXISTS；重复执行不会改动已有表。
CREATE TABLE IF NOT EXISTS ai_workflow_write_ledger (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  run_id BIGINT NOT NULL,
  node_key VARCHAR(64) NOT NULL,
  write_key VARCHAR(128) NOT NULL,
  target_table VARCHAR(64) NOT NULL,
  operation VARCHAR(16) NOT NULL,
  action VARCHAR(16) NOT NULL COMMENT 'CREATED / UPDATED / SKIPPED',
  row_id BIGINT NULL,
  affected_rows INT NOT NULL DEFAULT 0,
  detail_json TEXT NULL COMMENT '本行写入字段快照（审计用）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_write_uuid (uuid),
  UNIQUE KEY uk_ai_wf_write_row (run_id, node_key, write_key),
  KEY idx_ai_wf_write_run (run_id),
  KEY idx_ai_wf_write_table (target_table)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='AI 工作流写节点行级幂等账本';
