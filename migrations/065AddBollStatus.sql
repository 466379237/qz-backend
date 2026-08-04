-- ============================================================
-- 065 新增"BOLL指标"数据字典 + 为三张表新增 boll_status 字段
-- 涉及表：data_dicts / stock_pool / holding_snapshots / review_holdings
-- 用途：股票指标模块记录股票的布林带（BOLL）状态
--   - stock_pool：策略配置主存储（用户编辑）
--   - holding_snapshots：每日上传快照时从 stock_pool 读取并记录
--   - review_holdings：创建复盘时从快照复制 + 完成复盘时固化
-- 字典：boll_status（上区 / 下区 / 持续突破 / 持续下跌，value=label 直存中文）
-- ============================================================

-- 1. 清理旧数据（幂等处理，避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'boll_status';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', 'BOLL指标', 'boll_status', '', '', 0, TRUE,
        'BOLL指标分类字典，用于股票指标中标记股票的布林带状态', NOW(), NOW());

-- 3. 插入 ITEM 字典值（上区 / 下区 / 持续突破 / 持续下跌）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '上区', '上区', 1, TRUE, '股价位于布林带上区', NOW(), NOW()),
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '下区', '下区', 2, TRUE, '股价位于布林带下区', NOW(), NOW()),
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '持续突破', '持续突破', 3, TRUE, '股价持续向上突破布林带上轨', NOW(), NOW()),
  (UUID(), 'ITEM', 'BOLL指标', 'boll_status', '持续下跌', '持续下跌', 4, TRUE, '股价持续向下跌破布林带下轨', NOW(), NOW());

-- 4. stock_pool：策略配置主存储
ALTER TABLE stock_pool
  ADD COLUMN boll_status VARCHAR(16) DEFAULT NULL COMMENT 'BOLL指标（上区/下区/持续突破/持续下跌，用户在股票指标中设置）' AFTER dk_status;

-- 5. holding_snapshots：每日上传快照时从 stock_pool 读取并记录
ALTER TABLE holding_snapshots
  ADD COLUMN boll_status VARCHAR(16) DEFAULT NULL COMMENT 'BOLL指标（上传快照时从stock_pool快照）' AFTER dk_status;

-- 6. review_holdings：创建复盘时从 holding_snapshots 复制 + 完成复盘时固化
ALTER TABLE review_holdings
  ADD COLUMN boll_status VARCHAR(16) DEFAULT NULL COMMENT 'BOLL指标（创建复盘时从快照复制，完成复盘时固化）' AFTER dk_status;
