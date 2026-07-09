-- ============================================================
-- 迁移脚本 014: 添加持股状态数据字典
-- 功能：
--   1. 清理旧的 holding_status 数据（幂等处理）
--   2. 插入 CATALOG 类目行
--   3. 插入 ITEM 字典值行（持有/试探/稳定/紧急/撤离）
-- ============================================================

-- 1. 清理旧的 holding_status 数据（幂等处理，避免重复）
DELETE FROM data_dicts WHERE dict_key = 'holding_status';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES ('CATALOG', '持股状态', 'holding_status', '', '', 0, TRUE, '持股状态（持有/试探/稳定/紧急/撤离）', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
INSERT INTO data_dicts (dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  ('ITEM', '持股状态', 'holding_status', '持有', '持有', 1, TRUE, '正常持有', NOW(), NOW()),
  ('ITEM', '持股状态', 'holding_status', '试探', '试探', 2, TRUE, '试探性建仓', NOW(), NOW()),
  ('ITEM', '持股状态', 'holding_status', '稳定', '稳定', 3, TRUE, '盈利稳定', NOW(), NOW()),
  ('ITEM', '持股状态', 'holding_status', '紧急', '紧急', 4, TRUE, '触发警戒线', NOW(), NOW()),
  ('ITEM', '持股状态', 'holding_status', '撤离', '撤离', 5, TRUE, '触发撤离线', NOW(), NOW());
