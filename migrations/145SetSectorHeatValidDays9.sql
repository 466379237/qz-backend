-- ============================================================
-- 145 板块热度有效期 16 → 9 天（sys_configs.sector_heat_valid_days）
-- 背景：「投资板块」页 38评分与热度评分有效期统一收缩为 9 天
--       （38评分口径见 boardMa38Score.provider.ts 的 MA38_VALID_DAYS=9）
-- 分组：hotspot（常用设置「热点风向」分组，仍可在页面改）
-- 幂等：仅当当前值不等于 '9' 时更新，重复执行为空操作
-- ============================================================

UPDATE sys_configs
SET config_value = '9', updated_at = NOW()
WHERE config_key = 'sector_heat_valid_days'
  AND config_value <> '9'
  AND deleted_at IS NULL;