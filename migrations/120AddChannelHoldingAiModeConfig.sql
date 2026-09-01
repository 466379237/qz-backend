-- 渠道商持仓检查：AI 模式 / AI 模型配置键
-- 2026-08-31
-- 目标：为个人复盘「渠道商持仓检查」提供独立可控的 AI 模式与模型（多维智库）
-- 空值回退：channel_holding_ai_mode_id 空 → 回退 stock_ai_mode_id（股票AI模式）；_model_id 空 → 全局默认模型

-- 渠道商持仓检查 AI 模式（值为 ai_modes.id；空则运行时回退股票AI模式）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'channel_holding_ai_mode_id',
  '',
  '渠道商持仓检查AI模式',
  'ai',
  '个人复盘末尾「渠道商持仓检查」调用的AI模式，仅可选择启用中的模式（值为 ai_modes.id）；为空则回退股票AI模式',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'channel_holding_ai_mode_id' AND deleted_at IS NULL
);

-- 渠道商持仓检查 AI 模型（可空=全局默认）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'channel_holding_ai_model_id',
  '',
  '渠道商持仓检查AI模型',
  'ai',
  '渠道商持仓检查模块调用的大模型；为空则使用全局默认启用模型（值为 ai_models.id）',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'channel_holding_ai_model_id' AND deleted_at IS NULL
);