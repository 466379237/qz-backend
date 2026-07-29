-- ============================================================
-- 054 新增"DK状态"数据字典
-- 涉及表：data_dicts
-- 用途：策略配置中标记股票的DK状态（D状态/K状态）
-- 字典值：D / K
-- ============================================================

-- 1. 清理旧数据（幂等处理，避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'dk_status';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', 'DK状态', 'dk_status', '', '', 0, TRUE,
        'DK状态分类字典，用于策略配置中标记股票的DK状态', NOW(), NOW());

-- 3. 插入 ITEM 字典值（D状态 / K状态）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', 'DK状态', 'dk_status', 'D状态', 'D', 1, TRUE, 'D状态', NOW(), NOW()),
  (UUID(), 'ITEM', 'DK状态', 'dk_status', 'K状态', 'K', 2, TRUE, 'K状态', NOW(), NOW());
