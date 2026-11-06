-- ============================================================
-- 迁移脚本 181: 配额预检与回落治理（M2 缺口 1 修复）配套
-- 说明：
--   1) ai_workflow_write_claims 是写节点的「跨 run 业务批次幂等占位」，
--      batch_key 内嵌交易日，同一批次重跑靠它判定 REPLAYED；
--      它只增不减，需要按保留期清理，否则会无限膨胀。
--   2) 新增 created_at 索引，供清理任务按时间批量删除；
--      重复执行时 1061（索引已存在）由 migrate.ts 吞掉，保证幂等。
--   3) 保留天数走 sys_configs.ai_workflow_write_claims_retention_days，默认 30 天。
--      冲突时不覆盖运营已改的值（只刷新描述与启用位）。
-- ============================================================

ALTER TABLE ai_workflow_write_claims ADD KEY idx_ai_wf_claim_created (created_at);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES (UUID(), 'ai_workflow_write_claims_retention_days', '30', 'AI 工作流写批次占位保留天数', 'ai_workflow',
        'ai_workflow_write_claims 按 created_at 保留的天数，默认 30；批次键内嵌交易日，重试窗口远小于该值', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  enabled = 1,
  deleted_at = NULL;
