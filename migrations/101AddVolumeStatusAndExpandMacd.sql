-- ============================================================
-- 101 新增量能状态字典 + 扩充 MACD 字典 + 三张表加 volume_status 字段
-- 涉及表：data_dicts / stock_pool / holding_snapshots / review_holdings
-- 变更：
--   1. 存量数据：macd_status '金叉' -> '零上金叉'，'死叉' -> '零上死叉'（幂等）
--   2. 清理 macd_status 旧字典 ITEM，插入扩充后的 10 项完整集合
--   3. 新增 volume_status 字典（CATALOG + 8 条 ITEM）
--   4. 三张表 ALTER TABLE 加 volume_status 字段（AFTER macd_status）
-- ============================================================

-- ============================================================
-- Part 1：存量数据回填（旧金叉 -> 零上金叉，旧死叉 -> 零上死叉）
-- 必须在清理字典之前执行，否则旧值在字典中无匹配导致下拉显示空
-- ============================================================

-- stock_pool：旧金叉/死叉 -> 零上金叉/零上死叉
UPDATE stock_pool
SET macd_status = '零上金叉', updated_at = NOW()
WHERE macd_status = '金叉';

UPDATE stock_pool
SET macd_status = '零上死叉', updated_at = NOW()
WHERE macd_status = '死叉';

-- holding_snapshots：旧金叉/死叉 -> 零上金叉/零上死叉
UPDATE holding_snapshots
SET macd_status = '零上金叉'
WHERE macd_status = '金叉';

UPDATE holding_snapshots
SET macd_status = '零上死叉'
WHERE macd_status = '死叉';

-- review_holdings：旧金叉/死叉 -> 零上金叉/零上死叉
UPDATE review_holdings
SET macd_status = '零上金叉', updated_at = NOW()
WHERE macd_status = '金叉';

UPDATE review_holdings
SET macd_status = '零上死叉', updated_at = NOW()
WHERE macd_status = '死叉';

-- ============================================================
-- Part 2：扩充 macd_status 字典为 10 项（零轴位置 + 柱状图变化维度）
-- 幂等：先 DELETE 全部 ITEM，再 INSERT 完整集合
-- CATALOG 保留不删
-- ============================================================

DELETE FROM data_dicts
WHERE dict_key = 'macd_status'
  AND dict_row_type = 'ITEM';

INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '零上金叉',   '零上金叉',   1,  TRUE, 'MACD在零轴上方金叉，强势看多信号',        NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '零下金叉',   '零下金叉',   2,  TRUE, 'MACD在零轴下方金叉，反弹信号（谨慎）',   NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '趋势向上',   '趋势向上',   3,  TRUE, 'MACD趋势向上，红柱持续放大或绿柱持续缩短', NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '红柱放大',   '红柱放大',   4,  TRUE, 'MACD柱状图为红且持续放大，上涨动能强',  NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '下跌企稳',   '下跌企稳',   5,  TRUE, 'MACD下跌后企稳，绿柱缩短或走平',        NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '上涨迟滞',   '上涨迟滞',   6,  TRUE, 'MACD上涨动能减弱，红柱缩短',           NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '绿柱缩短',   '绿柱缩短',   7,  TRUE, 'MACD柱状图为绿但持续缩短，下跌动能减弱', NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '零上死叉',   '零上死叉',   8,  TRUE, 'MACD在零轴上方死叉，强势股回调信号',   NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '零下死叉',   '零下死叉',   9,  TRUE, 'MACD在零轴下方死叉，弱势看空信号',     NOW(), NOW()),
  (UUID(), 'ITEM', 'MACD指标', 'macd_status', '趋势向下',   '趋势向下',   10, TRUE, 'MACD趋势向下，绿柱持续放大或红柱持续缩短', NOW(), NOW());

-- ============================================================
-- Part 3：新增 volume_status 量能状态字典（CATALOG + 8 条 ITEM）
-- 幂等：先 DELETE 再 INSERT
-- ============================================================

DELETE FROM data_dicts WHERE dict_key = 'volume_status';

INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'CATALOG', '量能状态', 'volume_status', '', '', 0, TRUE,
          '量能状态分类字典，用于股票指标中标记量能配合情况', NOW(), NOW()),
  (UUID(), 'ITEM',    '量能状态', 'volume_status', '放量上涨', '放量上涨', 1, TRUE, '成交量放大且股价上涨，价量齐升',             NOW(), NOW()),
  (UUID(), 'ITEM',    '量能状态', 'volume_status', '缩量下跌', '缩量下跌', 2, TRUE, '成交量缩减且股价下跌，抛压减轻',             NOW(), NOW()),
  (UUID(), 'ITEM',    '量能状态', 'volume_status', '地量',     '地量',     3, TRUE, '成交量极度萎缩，接近阶段地量',               NOW(), NOW()),
  (UUID(), 'ITEM',    '量能状态', 'volume_status', '平量',     '平量',     4, TRUE, '成交量与前一交易日基本持平',                 NOW(), NOW()),
  (UUID(), 'ITEM',    '量能状态', 'volume_status', '缩量上涨', '缩量上涨', 5, TRUE, '上涨但成交量缩减，上涨动能不足',             NOW(), NOW()),
  (UUID(), 'ITEM',    '量能状态', 'volume_status', '放量下跌', '放量下跌', 6, TRUE, '成交量放大且股价下跌，恐慌抛售',             NOW(), NOW()),
  (UUID(), 'ITEM',    '量能状态', 'volume_status', '天量',     '天量',     7, TRUE, '成交量突发巨量，阶段天量，警惕见顶',         NOW(), NOW()),
  (UUID(), 'ITEM',    '量能状态', 'volume_status', '放量滞涨', '放量滞涨', 8, TRUE, '成交量放大但股价不涨，主力出货迹象',         NOW(), NOW());

-- ============================================================
-- Part 4：三张表新增 volume_status 字段
-- 若字段已存在则 ALTER 报错，这里先查 information_schema 做存在性判断
-- ============================================================

-- 4.1 stock_pool 加字段
SET @exist = (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'stock_pool'
    AND COLUMN_NAME = 'volume_status'
);
SET @sql = IF(@exist = 0,
  'ALTER TABLE stock_pool
     ADD COLUMN volume_status VARCHAR(16) DEFAULT NULL COMMENT ''量能状态（放量上涨/放量下跌/缩量上涨/缩量下跌/平量/天量/地量/放量滞涨，数据字典：volume_status）'' AFTER macd_status',
  'SELECT ''stock_pool.volume_status already exists'' AS msg'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 4.2 holding_snapshots 加字段
SET @exist = (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'holding_snapshots'
    AND COLUMN_NAME = 'volume_status'
);
SET @sql = IF(@exist = 0,
  'ALTER TABLE holding_snapshots
     ADD COLUMN volume_status VARCHAR(16) DEFAULT NULL COMMENT ''量能状态（上传快照时从stock_pool快照，数据字典：volume_status）'' AFTER macd_status',
  'SELECT ''holding_snapshots.volume_status already exists'' AS msg'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 4.3 review_holdings 加字段
SET @exist = (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'review_holdings'
    AND COLUMN_NAME = 'volume_status'
);
SET @sql = IF(@exist = 0,
  'ALTER TABLE review_holdings
     ADD COLUMN volume_status VARCHAR(16) DEFAULT NULL COMMENT ''量能状态（创建复盘时从快照复制，完成复盘时从stock_pool固化，数据字典：volume_status）'' AFTER macd_status',
  'SELECT ''review_holdings.volume_status already exists'' AS msg'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
