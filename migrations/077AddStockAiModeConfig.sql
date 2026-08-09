-- 股票 AI 模式（复盘 / 测评共用）
-- 2026-08-09
-- stock_ai_mode_id：ai_modes.id；优先回填「股票AI测评（多角色）」

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'stock_ai_mode_id',
  IFNULL((
    SELECT CAST(id AS CHAR)
    FROM ai_modes
    WHERE mode_name = '股票AI测评（多角色）'
      AND deleted_at IS NULL
    LIMIT 1
  ), ''),
  '股票AI模式（复盘/测评共用）',
  'ai',
  '复盘与股票测评共用的AI模式，仅可选择启用中的模式（值为 ai_modes.id）',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'stock_ai_mode_id' AND deleted_at IS NULL
);
