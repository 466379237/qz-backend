-- 热点风向 AI 模式 / 大模型配置
-- 2026-08-07
-- hotspot_ai_mode_id：ai_modes.id；优先回填「热点风向查询」
-- hotspot_ai_model_id：ai_models.id；可空表示使用全局默认模型

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'hotspot_ai_mode_id',
  IFNULL((
    SELECT CAST(id AS CHAR)
    FROM ai_modes
    WHERE mode_name = '热点风向查询'
      AND deleted_at IS NULL
    LIMIT 1
  ), ''),
  '热点风向AI模式',
  'ai',
  '热点风向模块调用的AI模式，仅可选择启用中的模式（值为 ai_modes.id）',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'hotspot_ai_mode_id' AND deleted_at IS NULL
);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'hotspot_ai_model_id',
  '',
  '热点风向AI模型',
  'ai',
  '热点风向模块调用的大模型；为空则使用全局默认启用模型（值为 ai_models.id）',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'hotspot_ai_model_id' AND deleted_at IS NULL
);
