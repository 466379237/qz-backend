-- ============================================================
-- 迁移 192: 聊天编排 + 本人确认字段
-- 作用：
--   1) ai_workflow_approvals 增加 allow_self_approve / decision_payload_json，
--      支持「用户确认本人操作」以及确认时提交最终载荷（做T 改价改量）；
--   2) chat_messages 增加 orchestration_json / route_type / route_key，
--      记录本次消息的路由决策、执行摘要与待补全状态。
-- 幂等：重复执行时对 1060/1061（列/索引已存在）由 migrate.ts 统一跳过。
-- ============================================================

ALTER TABLE ai_workflow_approvals
  ADD COLUMN allow_self_approve TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=仅发起人本人可确认';

ALTER TABLE ai_workflow_approvals
  ADD COLUMN decision_payload_json MEDIUMTEXT NULL COMMENT '确认时提交的最终载荷（覆盖暂停前预览）';

ALTER TABLE chat_messages
  ADD COLUMN orchestration_json MEDIUMTEXT NULL COMMENT '路由决策/执行摘要/待补全状态 JSON';

ALTER TABLE chat_messages
  ADD COLUMN route_type VARCHAR(16) NULL COMMENT 'chat / workflow / tool';

ALTER TABLE chat_messages
  ADD COLUMN route_key VARCHAR(64) NULL COMMENT '命中的 workflowKey 或 toolKey';
