-- ============================================================
-- 057 新增"股票标签"数据字典 + stock_pool 加字段
-- 涉及表：stock_pool, data_dicts
-- 用途：股票池标签功能，支持多标签（逗号分隔）
-- 字典值：长期 / 龙头 / 核心
-- ============================================================

-- 1. stock_pool 表新增 stock_tags 字段
ALTER TABLE stock_pool
  ADD COLUMN stock_tags varchar(64) DEFAULT NULL COMMENT '股票标签（逗号分隔，数据字典：stock_tags）';

-- 2. 清理旧数据（幂等处理，避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'stock_tags';

-- 3. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '股票标签', 'stock_tags', '', '', 0, TRUE,
        '股票标签分类（长期/龙头/核心）', NOW(), NOW());

-- 4. 插入 ITEM 字典值（长期 / 龙头 / 核心）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '股票标签', 'stock_tags', '长期', '长期', 1, TRUE, '长期持有', NOW(), NOW()),
  (UUID(), 'ITEM', '股票标签', 'stock_tags', '龙头', '龙头', 2, TRUE, '龙头股', NOW(), NOW()),
  (UUID(), 'ITEM', '股票标签', 'stock_tags', '核心', '核心', 3, TRUE, '核心持仓', NOW(), NOW());