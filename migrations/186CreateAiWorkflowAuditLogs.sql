-- 186: AI 工作流操作审计 ai_workflow_audit_logs（U3 后端留痕）
--
-- 作用：记录「谁、什么时候、对哪个工作流/提示词资产、哪个版本、做了什么」。
--   工作流：CREATE_WORKFLOW / SAVE_DRAFT / PUBLISH / ROLLBACK
--   提示词：PROMPT_ASSET_CREATE / PROMPT_VERSION_CREATE / PROMPT_STATUS
--
-- 设计要点（这是一张只增不删、会持续增长的表）：
--   1) 不放长文本：正文/定义/提示词内容一律不落本表，只存 255 字摘要 + 版本 id 引用；
--      definition_hash 定长 64，用于「草稿是否真的变了」比对，不引入重复大字段。
--   2) 操作人姓名做快照（operator_name）：用户后续改名不影响历史可读性。
--   3) target_key 冗余业务键，避免审计查询必须回 join 主表。
--   4) 索引按三种查询形态各给一条：按目标+时间、按操作人+时间、按动作+时间，
--      另加 created_at 单列索引支撑「全局时间范围」分页。
--
-- 幂等：CREATE TABLE IF NOT EXISTS；migrate.ts 重跑时按表存在整体跳过。

CREATE TABLE IF NOT EXISTS ai_workflow_audit_logs (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL,
  target_type VARCHAR(16) NOT NULL COMMENT 'WORKFLOW / PROMPT_ASSET',
  target_id BIGINT NULL COMMENT 'ai_workflows.id 或 ai_prompt_assets.id（对象已删也保留审计）',
  target_key VARCHAR(64) NULL COMMENT 'workflow_key / asset_key 冗余快照',
  action VARCHAR(32) NOT NULL COMMENT 'CREATE_WORKFLOW/SAVE_DRAFT/PUBLISH/ROLLBACK/PROMPT_*',
  version_id BIGINT NULL COMMENT '本次涉及的版本 id（无版本语义时为 NULL）',
  version_no INT NULL COMMENT '本次涉及的版本号',
  from_version_id BIGINT NULL COMMENT '发布/回滚前的线上版本 id',
  from_version_no INT NULL COMMENT '发布/回滚前的线上版本号',
  definition_hash VARCHAR(64) NULL COMMENT '草稿保存时的定义指纹（定长，非长文本）',
  operator_id BIGINT NOT NULL DEFAULT 0,
  operator_name VARCHAR(64) NULL COMMENT '操作人姓名快照',
  summary VARCHAR(255) NULL COMMENT '一句话摘要，禁止写入完整定义/提示词正文',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_audit_uuid (uuid),
  KEY idx_ai_wf_audit_target_time (target_type, target_key, created_at),
  KEY idx_ai_wf_audit_operator_time (operator_id, created_at),
  KEY idx_ai_wf_audit_action_time (action, created_at),
  KEY idx_ai_wf_audit_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='AI 工作流操作审计（只增不改）';
