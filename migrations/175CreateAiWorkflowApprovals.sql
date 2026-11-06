-- 175: 人工确认节点待办 ai_workflow_approvals（C-F approval）
-- 作用：approval 节点执行到该处时 run 置 WAITING_APPROVAL，并落一条待办；
--       批准/拒绝/超时全部写回本表，作为「谁在什么时候批/拒了什么」的审计事实源。
-- 幂等：CREATE TABLE IF NOT EXISTS；重复执行不会改动已有表。
-- 说明：同一 run + 同一节点只允许一条待办（uk_ai_wf_approval_run_node），
--       并发批准靠 status='PENDING' 的条件更新收敛，只有一次能生效。
CREATE TABLE IF NOT EXISTS ai_workflow_approvals (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  run_id BIGINT NOT NULL,
  workflow_id BIGINT NOT NULL,
  workflow_key VARCHAR(64) NOT NULL,
  version_id BIGINT NOT NULL,
  node_key VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'PENDING' COMMENT 'PENDING / APPROVED / REJECTED / EXPIRED',
  approver_user_ids VARCHAR(500) NULL COMMENT '显式确认人 id 列表（JSON 数组）',
  approver_roles VARCHAR(255) NULL COMMENT '角色范围（JSON 数组，如 ["SUPER_ADMIN","ADMIN"]）',
  requested_by BIGINT NOT NULL COMMENT 'run 触发人；发起人不能自批',
  prompt_text VARCHAR(500) NULL COMMENT '展示给确认人的提示文案',
  summary_json MEDIUMTEXT NULL COMMENT '展示给确认人的上游摘要 / would_write（截断后的 JSON）',
  summary_preview VARCHAR(500) NULL COMMENT '摘要预览（列表展示用）',
  timeout_seconds INT NOT NULL DEFAULT 3600,
  on_timeout VARCHAR(16) NOT NULL DEFAULT 'reject' COMMENT 'reject=按拒绝结束 / continue=超时继续',
  expires_at DATETIME NOT NULL,
  decided_by BIGINT NULL,
  decided_at DATETIME NULL,
  decision_comment VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_approval_uuid (uuid),
  UNIQUE KEY uk_ai_wf_approval_run_node (run_id, node_key),
  KEY idx_ai_wf_approval_status_expires (status, expires_at),
  KEY idx_ai_wf_approval_run (run_id),
  KEY idx_ai_wf_approval_decided (decided_by, decided_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='AI 工作流人工确认待办与审计';
