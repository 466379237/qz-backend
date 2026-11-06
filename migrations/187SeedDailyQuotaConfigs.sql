-- 187: 日级配额闸门配置（自然日累计，默认关）
--
-- 语义：不配置或值 <= 0 即「不限」，闸门完全不查库（零开销）。
--   ai_workflow_daily_max_llm_calls  当日累计真实 LLM 调用上限（次）
--   ai_workflow_daily_max_cost_yuan  当日累计成本上限（元）
--
-- 为什么要单独 seed 成空串，而不是直接给一个数字默认值：
--   给数字就等于上线即生效，行情火爆日可能直接把全部链路掐死；
--   空串在 dailyQuota.ts 的 parsePositiveNumber 里被解析为 null（不限），
--   运营显式填值才真正接管。这正是「默认关」的落地点。
--
-- 幂等：ON DUPLICATE KEY UPDATE 只刷新名称/分组/说明并清软删标记，
--   绝不覆盖运营已填的 config_value（否则重跑迁移会把闸门重新关掉）。

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_daily_max_llm_calls', '', 'AI 工作流日级调用上限（次）', 'ai_workflow',
   '按自然日统计 ai_mode_runs 已消耗的真实 LLM 调用；空或 <=0 = 不限（默认关）。触顶时新 run 直接失败且不回落 legacy', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_daily_max_cost_yuan', '', 'AI 工作流日级成本上限（元）', 'ai_workflow',
   '按自然日统计 ai_mode_runs.cost_yuan 累计；空或 <=0 = 不限（默认关）。触顶时新 run 直接失败且不回落 legacy', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  deleted_at = NULL;
