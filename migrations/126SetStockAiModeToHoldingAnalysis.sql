-- 股票 AI 模式（复盘 / 测评共用）切换为「多角色持仓分析（多头空头行业成交量）」id=4
-- 2026-09-03；仅在目标模式存在且未删除时更新，幂等可重跑
UPDATE sys_configs
SET config_value = (
  SELECT CAST(id AS CHAR)
  FROM ai_modes
  WHERE id = 4 AND deleted_at IS NULL
  LIMIT 1
)
WHERE config_key = 'stock_ai_mode_id' AND deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM ai_modes WHERE id = 4 AND deleted_at IS NULL);
