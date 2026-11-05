-- ============================================================
-- 迁移脚本 163: AI 工作流执行记录 / 节点 trace（P0 地基）
-- 关键设计（规避既有 ER_OUT_OF_SORTMEMORY 坑）：
--   1) ai_workflow_runs 主表「零 mediumtext」，列表查询怎么查都不会把大字段带进 filesort；
--   2) 请求/响应/断点数据全部下沉到 ai_workflow_step_runs 的 input_json / output_json，
--      只允许按 run_id 或单条 step_id 读取；
--   3) 三个列表索引都按「过滤列 + 排序列」组成复合索引，避免 filesort：
--      (workflow_id, started_at)、(trigger_user_id, status, started_at)、(status, started_at)。
--   4) 全部 CREATE TABLE IF NOT EXISTS，重复执行安全。
-- ============================================================

CREATE TABLE IF NOT EXISTS ai_workflow_runs (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  workflow_id BIGINT NOT NULL COMMENT '关联 ai_workflows.id',
  version_id BIGINT NOT NULL COMMENT '记录跑的是哪个版本，便于复现',
  run_no VARCHAR(40) NOT NULL COMMENT 'WF{workflowId}-{yyyymmddHHmmss}-{4位随机}',
  trigger_type VARCHAR(16) NOT NULL DEFAULT 'MANUAL' COMMENT 'MANUAL/API/SCHEDULED',
  trigger_user_id BIGINT NOT NULL COMMENT '发起用户',
  biz_key VARCHAR(128) DEFAULT NULL COMMENT '业务关联键（股票 keyword/code 等）',
  status VARCHAR(16) NOT NULL DEFAULT 'RUNNING' COMMENT 'RUNNING/SUCCESS/FAILED/CANCELLED/INTERRUPTED',
  current_node_key VARCHAR(64) DEFAULT NULL COMMENT '断点节点，供 resume',
  total_steps INT NOT NULL DEFAULT 0,
  llm_calls INT NOT NULL DEFAULT 0,
  tool_calls INT NOT NULL DEFAULT 0,
  prompt_tokens INT NOT NULL DEFAULT 0,
  completion_tokens INT NOT NULL DEFAULT 0,
  cost_yuan DECIMAL(10,6) NOT NULL DEFAULT 0 COMMENT '与 ai_mode_runs.cost_yuan 同精度',
  duration_ms INT NOT NULL DEFAULT 0,
  error_code INT DEFAULT NULL COMMENT '项目错误码',
  error_message VARCHAR(500) DEFAULT NULL COMMENT '截断到 500，完整堆栈进 trace',
  fallback_used TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否回落旧路径',
  started_at DATETIME NOT NULL,
  finished_at DATETIME DEFAULT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_run_uuid (uuid),
  UNIQUE KEY uk_ai_wf_run_no (run_no),
  KEY idx_ai_wf_run_wf_started (workflow_id, started_at),
  KEY idx_ai_wf_run_user_status_started (trigger_user_id, status, started_at),
  KEY idx_ai_wf_run_status_started (status, started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 工作流执行记录主表（无大字段）';

CREATE TABLE IF NOT EXISTS ai_workflow_step_runs (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  run_id BIGINT NOT NULL COMMENT '关联 ai_workflow_runs.id',
  node_key VARCHAR(64) NOT NULL,
  node_type VARCHAR(16) NOT NULL,
  handler_key VARCHAR(64) DEFAULT NULL,
  seq INT NOT NULL COMMENT '本次执行内的实际顺序，从 1 起',
  status VARCHAR(16) NOT NULL COMMENT 'RUNNING/SUCCESS/FAILED/SKIPPED',
  attempt_no INT NOT NULL DEFAULT 1 COMMENT '重试序号，1=首跑',
  input_summary VARCHAR(500) DEFAULT NULL COMMENT '列表展示用摘要',
  output_summary VARCHAR(500) DEFAULT NULL COMMENT '列表展示用摘要',
  input_json MEDIUMTEXT DEFAULT NULL COMMENT '仅详情接口按 run_id/step_id 读取',
  output_json MEDIUMTEXT DEFAULT NULL COMMENT 'resume 的断点数据源',
  error_message TEXT DEFAULT NULL COMMENT '完整错误',
  duration_ms INT NOT NULL DEFAULT 0,
  started_at DATETIME NOT NULL,
  finished_at DATETIME DEFAULT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_step_uuid (uuid),
  KEY idx_ai_wf_step_run_seq (run_id, seq),
  KEY idx_ai_wf_step_run_node (run_id, node_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 工作流节点 trace（大字段唯一落点）';
