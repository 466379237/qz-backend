-- 复盘关注股购入检查：review_records 落库列 + AI 配置键
-- 2026-08-10

-- review_records.watchlist_purchase_check：JSON（候选股 AI 建议 + 人工确认）
ALTER TABLE review_records
  ADD COLUMN watchlist_purchase_check JSON NULL
  COMMENT '关注股购入检查结果（AI建议+人工确认）'
  AFTER ai_review_result;

-- 关注股购入检查 AI 模式（值为 ai_modes.id；空则运行时回退 stock_ai_mode_id）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'watchlist_purchase_ai_mode_id',
  '',
  '关注股购入检查AI模式',
  'ai',
  '个人复盘末尾「关注股购入检查」调用的AI模式，仅可选择启用中的模式（值为 ai_modes.id）；为空则回退股票AI模式',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'watchlist_purchase_ai_mode_id' AND deleted_at IS NULL
);

-- 关注股购入检查 AI 模型（可空=全局默认）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'watchlist_purchase_ai_model_id',
  '',
  '关注股购入检查AI模型',
  'ai',
  '关注股购入检查模块调用的大模型；为空则使用全局默认启用模型（值为 ai_models.id）',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'watchlist_purchase_ai_model_id' AND deleted_at IS NULL
);
