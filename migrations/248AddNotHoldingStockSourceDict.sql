-- ============================================================
-- 248 stock_source 字典新增「不再持有」
-- 背景：渠道商股票是动态的，可能今天在渠道商清单里、明天被移出（取消）。
--       个人复盘环节1（渠道商股票判断）确认通过后，前端拉取最新渠道商
--       股票清单比对持仓，发现取消的股票会自动把 stock_pool.stock_source
--       调整为该值（NOT_HOLDING），并在环节2 标注「已被取消」。
-- 列清单与近期字典种子（147）一致：dict_row_type / sort / description。
-- 幂等：NOT EXISTS 守卫，重复执行影响 0 行。
-- ============================================================

INSERT INTO data_dicts
  (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
SELECT UUID(), 'ITEM', '股票来源', 'stock_source', '不再持有', 'NOT_HOLDING', 5, TRUE,
       '渠道商股票已被取消，原渠道商来源自动调整', NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM data_dicts
  WHERE dict_key = 'stock_source' AND dict_value = 'NOT_HOLDING' AND deleted_at IS NULL
);
