-- ============================================================
-- 迁移脚本 192: 补齐工作流 LLM 节点缺失的智能体配置行
-- 说明：
--   1) 只补「配置行不存在」的情况，不覆盖运营已改过的 config_value；
--   2) 值统一留空，由 create-*-ai-mode.mjs 种子脚本回填实际 ai_modes.id；
--   3) 覆盖 event / watchlist_purchase / weekly_analysis 三组（模式 + 模型）。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'event_ai_mode_id', '', '关注事件AI模式', 'ai', '关注事件影响分析选用的智能体（ai_modes.id）', 1, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'event_ai_mode_id' AND deleted_at IS NULL);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'event_ai_model_id', '', '关注事件AI模型', 'ai', '关注事件影响分析选用的大模型（ai_models.id，空=全局默认）', 1, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'event_ai_model_id' AND deleted_at IS NULL);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'watchlist_purchase_ai_mode_id', '', '关注股购入检查AI模式', 'ai', '关注股购入检查选用的智能体（ai_modes.id）', 1, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'watchlist_purchase_ai_mode_id' AND deleted_at IS NULL);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'watchlist_purchase_ai_model_id', '', '关注股购入检查AI模型', 'ai', '关注股购入检查选用的大模型（ai_models.id，空=全局默认）', 1, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'watchlist_purchase_ai_model_id' AND deleted_at IS NULL);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'weekly_analysis_ai_mode_id', '', '周分析AI模式', 'ai', '周分析选用的智能体（ai_modes.id）', 1, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'weekly_analysis_ai_mode_id' AND deleted_at IS NULL);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'weekly_analysis_ai_model_id', '', '周分析AI模型', 'ai', '周分析选用的大模型（ai_models.id，空=全局默认）', 1, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'weekly_analysis_ai_model_id' AND deleted_at IS NULL);
