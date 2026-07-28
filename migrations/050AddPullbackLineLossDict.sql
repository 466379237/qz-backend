-- ============================================================
-- 050 新增"亏损模式专用回跌线"数据字典
-- 涉及表：data_dicts
-- 用途：当 highestProfit < profit_buffer_threshold（默认 100）时，
--       警戒线/撤离线强制使用此字典默认套餐（6_10），忽略 stock_pool 配置
-- 默认套餐：6_10（警戒 6% / 撤离 10%）
-- 字典值格式：警戒线_撤离线（如 6_10）
-- ============================================================

-- 1. 清理旧数据（幂等处理，避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'pullback_line_loss';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '回跌线（亏损模式）', 'pullback_line_loss', '', '', 0, TRUE,
        '亏损模式专用警戒线/撤离线套餐。当 highestProfit < profit_buffer_threshold 时强制使用此字典，忽略 stock_pool 配置',
        NOW(), NOW());

-- 3. 插入默认套餐 ITEM 行（dict_value 格式：警戒线_撤离线）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '回跌线（亏损模式）', 'pullback_line_loss', '默认套餐', '6_10', 1, TRUE,
   '亏损模式默认套餐：从成本价下跌 6% 触发警戒，下跌 10% 触发撤离', NOW(), NOW());
