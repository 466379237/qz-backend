-- ============================================================
-- 067 新增"股票方案"数据字典（按盈亏模式区分）
-- 涉及表：data_dicts
-- 用途：个人复盘笔记中选择股票方案
--   盈利模式（stock_plan_profit）：固利、创高
--   亏本模式（stock_plan_loss）：静待、做T、即将放弃
-- ============================================================

-- ---------- 盈利模式 ----------
-- 1. 清理旧数据（幂等处理）
DELETE FROM data_dicts WHERE dict_key = 'stock_plan_profit';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '股票方案（盈利模式）', 'stock_plan_profit', '', '', 0, TRUE,
        '盈利模式下的股票方案选项（个人复盘）', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '股票方案（盈利模式）', 'stock_plan_profit', '固利', '固利', 1, TRUE, '锁定利润，稳健持有', NOW(), NOW()),
  (UUID(), 'ITEM', '股票方案（盈利模式）', 'stock_plan_profit', '创高', '创高', 2, TRUE, '冲击新高，继续持有', NOW(), NOW());

-- ---------- 亏本模式 ----------
-- 4. 清理旧数据（幂等处理）
DELETE FROM data_dicts WHERE dict_key = 'stock_plan_loss';

-- 5. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '股票方案（亏本模式）', 'stock_plan_loss', '', '', 0, TRUE,
        '亏本模式下的股票方案选项（个人复盘）', NOW(), NOW());

-- 6. 插入 ITEM 字典值行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '股票方案（亏本模式）', 'stock_plan_loss', '静待', '静待', 1, TRUE, '观望等待，暂不操作', NOW(), NOW()),
  (UUID(), 'ITEM', '股票方案（亏本模式）', 'stock_plan_loss', '做T', '做T', 2, TRUE, '通过做T摊薄成本', NOW(), NOW()),
  (UUID(), 'ITEM', '股票方案（亏本模式）', 'stock_plan_loss', '即将放弃', '即将放弃', 3, TRUE, '准备止损离场', NOW(), NOW());
