-- 复盘管理默认 AI 模式配置
-- 2026-08-06
-- config_value 存 ai_modes.id；优先回填「持仓智能分析（妙想金融）」的 id

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'review_ai_mode_id',
  IFNULL((
    SELECT CAST(id AS CHAR)
    FROM ai_modes
    WHERE mode_name = '持仓智能分析（妙想金融）'
      AND deleted_at IS NULL
    LIMIT 1
  ), ''),
  '复盘AI模式',
  'ai',
  '复盘管理调用的AI模式，仅可选择启用中的模式（值为 ai_modes.id）',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'review_ai_mode_id' AND deleted_at IS NULL
);
