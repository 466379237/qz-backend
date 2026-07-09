-- ============================================================
-- 迁移脚本 010: 添加交易方向和是否数据字典
-- 功能：
--   1. 清理 trade_direction 旧 ITEM 行（来自 004 迁移，缺少 CATALOG 行和 dict_key）
--   2. 插入 trade_direction CATALOG 行 + ITEM 行（买、卖、初始化、做T）
--   3. 插入 yes_no CATALOG 行 + ITEM 行（是、否）
-- ============================================================

-- 1. 清理 trade_direction 旧 ITEM 行（使用 dict_type 查询旧数据）
DELETE FROM data_dicts WHERE dict_type = 'trade_direction';

-- 2. 插入 trade_direction CATALOG 类目行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES ('CATALOG', '交易方向', 'trade_direction', '', '', 0, TRUE, '交易方向（买入/卖出/初始化/做T）', NOW(), NOW());

-- 3. 插入 trade_direction ITEM 字典值行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  ('ITEM', '交易方向', 'trade_direction', '买', 'BUY', 1, TRUE, '买入方向', NOW(), NOW()),
  ('ITEM', '交易方向', 'trade_direction', '卖', 'SELL', 2, TRUE, '卖出方向', NOW(), NOW()),
  ('ITEM', '交易方向', 'trade_direction', '初始化', 'INIT', 3, TRUE, '初始化方向', NOW(), NOW()),
  ('ITEM', '交易方向', 'trade_direction', '做T', 'T_TRADE', 4, TRUE, '做T方向', NOW(), NOW());

-- 4. 插入 yes_no CATALOG 类目行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES ('CATALOG', '是否', 'yes_no', '', '', 0, TRUE, '是否选择（是/否）', NOW(), NOW());

-- 5. 插入 yes_no ITEM 字典值行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  ('ITEM', '是否', 'yes_no', '是', 'YES', 1, TRUE, '是', NOW(), NOW()),
  ('ITEM', '是否', 'yes_no', '否', 'NO', 2, TRUE, '否', NOW(), NOW());
