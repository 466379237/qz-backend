-- ============================================================
-- 迁移脚本 023: 添加股票来源数据字典
-- 功能：
--   1. 清理旧的 stock_source 数据（幂等处理）
--   2. 插入 CATALOG 类目行
--   3. 插入 ITEM 字典值行（自选/北向大师/乘风而上/早盘之星）
-- ============================================================

-- 1. 清理旧的 stock_source 数据（幂等处理，避免重复）
DELETE FROM data_dicts WHERE dict_key = 'stock_source';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES ('CATALOG', '股票来源', 'stock_source', '', '', 0, TRUE, '股票来源（自选/北向大师/乘风而上/早盘之星）', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  ('ITEM', '股票来源', 'stock_source', '自选', 'SELF_SELECT', 1, TRUE, '自选股票', NOW(), NOW()),
  ('ITEM', '股票来源', 'stock_source', '北向大师', 'NORTH_MASTER', 2, TRUE, '北向大师推荐', NOW(), NOW()),
  ('ITEM', '股票来源', 'stock_source', '乘风而上', 'RIDE_THE_WIND', 3, TRUE, '乘风而上推荐', NOW(), NOW()),
  ('ITEM', '股票来源', 'stock_source', '早盘之星', 'MORNING_STAR', 4, TRUE, '早盘之星推荐', NOW(), NOW());
