-- ============================================================
-- 迁移 210: 子工作流调用关系（跨层等待）
--   1) ai_workflow_runs 增加 parent_run_id / parent_node_key：
--      记录「本 run 由哪个父 run 的哪个 workflow 节点发起」，用于父流程挂起后续跑与父子追溯；
--   2) 只加可空列与索引，存量 run 全部为 NULL，行为不变；
--   3) 幂等：重复执行时列/索引已存在（1060/1061）由 migrate.ts 忽略。
-- ============================================================

ALTER TABLE ai_workflow_runs
  ADD COLUMN parent_run_id BIGINT NULL COMMENT '父 run id（子工作流调用时写入）' AFTER shadow_mode,
  ADD COLUMN parent_node_key VARCHAR(64) NULL COMMENT '父 run 中发起调用的 workflow 节点 key' AFTER parent_run_id;

CREATE INDEX idx_ai_wf_run_parent ON ai_workflow_runs (parent_run_id);
