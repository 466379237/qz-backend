-- ============================================================
-- 迁移脚本 168: AI 工作流运行期能力（C-D：失败策略 / 配额 / 幂等 / 影子）
--
-- 内容：
--   1) ai_workflow_runs 增加 shadow_mode（影子执行标记）；
--   2) ai_workflow_step_runs 增加迭代 / 分支 / 写副作用列（C-C 迭代 trace 也复用）；
--   3) 新表 ai_workflow_run_vars（C-B4 变量快照，resume 恢复）；
--   4) 新表 ai_workflow_idempotency（C-D3 幂等键，同键只建一条 run）。
--
-- 幂等性说明：
--   MySQL 不支持 ADD COLUMN IF NOT EXISTS。本文件把每个列拆成独立 ALTER，
--   重复执行时列已存在返回 1060、索引已存在返回 1061，由 migrate.ts 的 168 注册块
--   逐条识别并跳过；CREATE TABLE IF NOT EXISTS 本身幂等；新列都带默认值/NULL，
--   存量行自动获得旧行为（shadow_mode=0、write_effect=0、shadow_blocked=0、迭代列为 NULL）。
-- ============================================================

ALTER TABLE ai_workflow_runs
  ADD COLUMN shadow_mode TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'C-D5 影子执行：1=writeEffect 节点只 propose 不写库';

ALTER TABLE ai_workflow_step_runs
  ADD COLUMN iteration_no INT DEFAULT NULL COMMENT 'C-C 迭代序号（单节点执行为 NULL）';

ALTER TABLE ai_workflow_step_runs
  ADD COLUMN iteration_key VARCHAR(128) DEFAULT NULL COMMENT 'C-C 迭代键（如股票代码）';

ALTER TABLE ai_workflow_step_runs
  ADD COLUMN parent_step_id BIGINT DEFAULT NULL COMMENT 'C-C 父容器 step id';

ALTER TABLE ai_workflow_step_runs
  ADD COLUMN edge_key VARCHAR(160) DEFAULT NULL COMMENT '实际走过的边（branch 命中边可据此复盘）';

ALTER TABLE ai_workflow_step_runs
  ADD COLUMN write_effect TINYINT(1) NOT NULL DEFAULT 0 COMMENT '节点是否声明写副作用';

ALTER TABLE ai_workflow_step_runs
  ADD COLUMN shadow_blocked INT NOT NULL DEFAULT 0 COMMENT '影子模式被写守卫拦截次数（0/1）';

ALTER TABLE ai_workflow_step_runs
  ADD COLUMN would_write_json MEDIUMTEXT DEFAULT NULL COMMENT '影子执行 propose 的「本来会写什么」';

ALTER TABLE ai_workflow_step_runs
  ADD INDEX idx_ai_wf_step_run_edge (run_id, edge_key);

CREATE TABLE IF NOT EXISTS ai_workflow_run_vars (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  run_id BIGINT NOT NULL COMMENT '关联 ai_workflow_runs.id',
  var_name VARCHAR(64) NOT NULL COMMENT 'run 级变量名（节点 outputs 声明）',
  value_json MEDIUMTEXT NOT NULL COMMENT 'JSON 编码的变量值',
  source_node_key VARCHAR(64) NOT NULL COMMENT '首次写入的节点（写冲突定位/审计）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_run_var_uuid (uuid),
  UNIQUE KEY uk_ai_wf_run_var_name (run_id, var_name),
  KEY idx_ai_wf_run_var_run (run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 工作流 run 级变量快照（resume 恢复，写一次不可变）';

CREATE TABLE IF NOT EXISTS ai_workflow_idempotency (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT NOT NULL AUTO_INCREMENT,
  workflow_id BIGINT NOT NULL COMMENT '关联 ai_workflows.id',
  idem_key VARCHAR(128) NOT NULL COMMENT '调用方幂等键',
  run_id BIGINT DEFAULT NULL COMMENT '预留期可为 NULL，绑定后指向 ai_workflow_runs.id',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ai_wf_idem_uuid (uuid),
  UNIQUE KEY uk_ai_wf_idem_key (workflow_id, idem_key),
  KEY idx_ai_wf_idem_run (run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 工作流幂等键（(workflow_id, idem_key) 唯一，同键只建一条 run）';
