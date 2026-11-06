-- 189: 采纳日级配额建议值（1000 次 / 15 元）
--
-- 187 只 seed 了空串（闸门默认关），本迁移把压测得出的建议值写入：
--   ai_workflow_daily_max_llm_calls = 1000
--   ai_workflow_daily_max_cost_yuan = 15
--
-- 依据（详见灰度运营手册第 8 节）：
--   历史 74 个活跃日：日调用 p50=163 / p95=578，剔除回归测试风暴后 p95=488、max=595；
--   稳定运营日 140~189 次、1.74~3.17 元；
--   9 条链路开启后的理论正常日 500~700 次，批量打满上限约 1000 次；
--   成本按 1000 次 × 约 0.013 元/次 再上浮 15% → 15 元。
--
-- 只改这两个值，不触碰 ai_workflow_enabled 与 9 条链路的 enabled：
--   闸门可独立于灰度开启，链路仍全部由灰度开关控制。
--
-- 幂等 + 尊重运营：仅当当前值为 NULL / 空串时才写入；
--   运营后续调过的值（含 '0'=不限）不会被重跑迁移覆盖。

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'ai_workflow_daily_max_llm_calls', '1000', 'AI 工作流日级调用上限（次）', 'ai_workflow',
   '按自然日统计 ai_mode_runs 已消耗的真实 LLM 调用；空或 <=0 = 不限。189 起默认 1000 次（压测建议值）', 1, NOW(), NOW()),
  (UUID(), 'ai_workflow_daily_max_cost_yuan', '15', 'AI 工作流日级成本上限（元）', 'ai_workflow',
   '按自然日统计 ai_mode_runs.cost_yuan 累计；空或 <=0 = 不限。189 起默认 15 元（压测建议值）', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  config_group = VALUES(config_group),
  description = VALUES(description),
  config_value = IF(config_value IS NULL OR TRIM(config_value) = '', VALUES(config_value), config_value),
  deleted_at = NULL,
  updated_at = NOW();
