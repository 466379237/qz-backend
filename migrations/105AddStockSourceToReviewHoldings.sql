-- ============================================================
-- 105 review_holdings 增加「股票来源 + 渠道商 3 字段」+ 历史数据回补
-- 背景：个人复盘页展示的股票来源依赖 review_holdings 持久化存储；
--      此前 review_holdings 无此 4 列，导致所有复盘的股票来源全空，
--      只能靠前端 autoFill 从渠道商模块兜底，且容易因字典映射差异静默失败。
-- 目标：
--   1. 在 review_holdings 表追加 stock_source / channel_buy_range / channel_stop_loss_range / channel_position
--   2. 历史数据从 stock_pool 按 (user_id, stock_code) 关联一次性回补
-- ============================================================

-- 1. 加列（使用存储过程/IF NOT EXISTS 的 MySQL 5.7/8.0 兼容写法：重复执行不会报错）
--    每列用 SET @dummy = IF( ... , ..., ... ) 动态检查列是否存在，配合 PREPARE/EXECUTE 幂等执行

-- 1.1 stock_source
SET @ddl = IF(
  EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'review_holdings'
      AND COLUMN_NAME = 'stock_source'
  ),
  'SELECT 1',
  'ALTER TABLE review_holdings ADD COLUMN stock_source VARCHAR(32) DEFAULT NULL COMMENT ''股票来源（创建复盘时从stock_pool固化；完成个人复盘再以本次值覆盖，数据字典：stock_source）'' AFTER volume_status'
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 1.2 channel_buy_range
SET @ddl = IF(
  EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'review_holdings'
      AND COLUMN_NAME = 'channel_buy_range'
  ),
  'SELECT 1',
  'ALTER TABLE review_holdings ADD COLUMN channel_buy_range VARCHAR(64) DEFAULT NULL COMMENT ''渠道商调入区间（来源为渠道商时固化，数据字典：channel_buy_range）'' AFTER stock_source'
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 1.3 channel_stop_loss_range
SET @ddl = IF(
  EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'review_holdings'
      AND COLUMN_NAME = 'channel_stop_loss_range'
  ),
  'SELECT 1',
  'ALTER TABLE review_holdings ADD COLUMN channel_stop_loss_range VARCHAR(64) DEFAULT NULL COMMENT ''渠道商止损区间（来源为渠道商时固化，数据字典：channel_stop_loss_range）'' AFTER channel_buy_range'
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 1.4 channel_position
SET @ddl = IF(
  EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'review_holdings'
      AND COLUMN_NAME = 'channel_position'
  ),
  'SELECT 1',
  'ALTER TABLE review_holdings ADD COLUMN channel_position VARCHAR(16) DEFAULT NULL COMMENT ''渠道商仓位（来源为渠道商时固化，数据字典：channel_position）'' AFTER channel_stop_loss_range'
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- 2. 历史数据回补（幂等：仅当 review_holdings.stock_source IS NULL 才写）
--    按 review_records.user_id + stock_code 关联 stock_pool
-- ============================================================
UPDATE review_holdings rh
INNER JOIN review_records rr ON rr.id = rh.review_id
INNER JOIN stock_pool   sp
        ON sp.stock_code = rh.stock_code
       AND sp.user_id    = rr.user_id
       AND sp.deleted_at IS NULL
SET rh.stock_source            = COALESCE(rh.stock_source,            sp.stock_source),
    rh.channel_buy_range       = COALESCE(rh.channel_buy_range,       sp.channel_buy_range),
    rh.channel_stop_loss_range = COALESCE(rh.channel_stop_loss_range, sp.channel_stop_loss_range),
    rh.channel_position        = COALESCE(rh.channel_position,        sp.channel_position)
WHERE rh.stock_source IS NULL;
