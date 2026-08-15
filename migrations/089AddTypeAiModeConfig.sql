-- ETF / 可转债复盘 AI 模式配置
-- 2026-08-14
-- etf_ai_mode_id：ai_modes.id；为空则回退股票AI模式（stock_ai_mode_id）
-- cb_ai_mode_id：ai_modes.id；为空则回退股票AI模式（stock_ai_mode_id）

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'etf_ai_mode_id',
  '',
  'ETF复盘AI模式',
  'ai',
  '复盘管理中 ETF 持仓调用的AI模式，仅可选择启用中的模式（值为 ai_modes.id）；为空则回退股票AI模式',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'etf_ai_mode_id' AND deleted_at IS NULL
);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'cb_ai_mode_id',
  '',
  '可转债复盘AI模式',
  'ai',
  '复盘管理中可转债持仓调用的AI模式，仅可选择启用中的模式（值为 ai_modes.id）；为空则回退股票AI模式',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'cb_ai_mode_id' AND deleted_at IS NULL
);
