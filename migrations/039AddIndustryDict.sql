-- ============================================================
-- 迁移脚本 039: 添加行业数据字典
-- 功能：
--   1. 清理旧的 industry 数据（dict_type 旧格式 + dict_key 新格式，幂等处理）
--   2. 插入 CATALOG 类目行
--   3. 插入 ITEM 字典值行（20 个常见行业分类）
-- ============================================================

-- 1. 清理旧数据（幂等处理，避免重复）
DELETE FROM data_dicts WHERE dict_key = 'industry';
DELETE FROM data_dicts WHERE dict_type = 'industry' AND (dict_key IS NULL OR dict_key = '');

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES ('CATALOG', '行业分类', 'industry', '', '', 0, TRUE, '行业分类', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  ('ITEM', '行业分类', 'industry', '银行', 'BANK', 1, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '证券', 'SECURITIES', 2, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '科技', 'TECH', 3, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '医药生物', 'MEDICAL', 4, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '电子', 'ELECTRONICS', 5, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '计算机', 'COMPUTER', 6, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '通信', 'TELECOM', 7, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '食品饮料', 'FOOD_BEVERAGE', 8, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '汽车', 'AUTO', 9, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '新能源', 'NEW_ENERGY', 10, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '房地产', 'REAL_ESTATE', 11, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '有色金属', 'NONFERROUS', 12, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '钢铁', 'STEEL', 13, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '建筑装饰', 'BUILDING_DECORATION', 14, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '机械设备', 'MACHINERY', 15, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '国防军工', 'NATIONAL_DEFENSE', 16, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '传媒', 'MEDIA', 17, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '商贸零售', 'COMMERCIAL_RETAIL', 18, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '交通运输', 'TRANSPORTATION', 19, TRUE, NULL, NOW(), NOW()),
  ('ITEM', '行业分类', 'industry', '公用事业', 'PUBLIC_UTILITIES', 20, TRUE, NULL, NOW(), NOW());
