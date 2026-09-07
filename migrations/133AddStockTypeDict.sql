-- ============================================================
-- 迁移脚本 133: 添加股票类型数据字典
-- 功能：
--   1. 清理旧的 stock_type 数据（幂等处理）
--   2. 插入 CATALOG 类目行
--   3. 插入 ITEM 字典值行（普通股票/主力股票）
-- ============================================================

-- 1. 清理旧的 stock_type 数据（幂等处理，避免重复）
DELETE FROM data_dicts WHERE dict_key = 'stock_type';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '股票类型', 'stock_type', '', '', 0, TRUE, '股票类型（普通股票/主力股票）', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '股票类型', 'stock_type', '普通股票', 'NORMAL', 1, TRUE, '普通股票', NOW(), NOW()),
  (UUID(), 'ITEM', '股票类型', 'stock_type', '主力股票', 'MAIN', 2, TRUE, '主力股票', NOW(), NOW());
