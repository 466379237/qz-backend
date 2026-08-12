-- ============================================================
-- 080 新增"MACD指标"数据字典 + 为三张表新增 macd_status 字段
-- 涉及表：data_dicts / stock_pool / holding_snapshots / review_holdings
-- 用途：股票指标模块记录 MACD 状态
--   - stock_pool：策略配置主存储（用户编辑）
--   - holding_snapshots：每日上传快照时从 stock_pool 读取并记录
--   - review_holdings：创建复盘时从快照复制 + 完成复盘时固化
-- 字典：macd_status（金叉 / 趋势向上 / 死叉 / 趋势向下，value=label 直存中文）
-- ============================================================

-- 1. 清理旧数据（幂等处理，避免重复插入）
DELETE FROM data_dicts WHERE dict_key = 'macd_status';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', 'MACD指标', 'macd_status', '', '', 0, TRUE,
        'MACD指标分类字典，用于股票指标中标记MACD状态', NOW(), NOW());

-- 3. 插入 ITEM 字典值（金叉 / 趋势向上 / 死叉 / 趋势向下）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '金叉', '金叉', 1, TRUE, 'MACD金叉', NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '趋势向上', '趋势向上', 2, TRUE, 'MACD趋势向上', NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '死叉', '死叉', 3, TRUE, 'MACD死叉', NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '趋势向下', '趋势向下', 4, TRUE, 'MACD趋势向下', NOW(), NOW());

-- 4. stock_pool：策略配置主存储
ALTER TABLE stock_pool
  ADD COLUMN macd_status VARCHAR(16) DEFAULT NULL COMMENT 'MACD指标（金叉/趋势向上/死叉/趋势向下，用户在股票指标中设置）' AFTER skdj_status;

-- 5. holding_snapshots：每日上传快照时从 stock_pool 读取并记录
ALTER TABLE holding_snapshots
  ADD COLUMN macd_status VARCHAR(16) DEFAULT NULL COMMENT 'MACD指标（上传快照时从stock_pool快照）' AFTER skdj_status;

-- 6. review_holdings：创建复盘时从 holding_snapshots 复制 + 完成复盘时固化
ALTER TABLE review_holdings
  ADD COLUMN macd_status VARCHAR(16) DEFAULT NULL COMMENT 'MACD指标（创建复盘时从快照复制，完成复盘时固化）' AFTER skdj_status;
