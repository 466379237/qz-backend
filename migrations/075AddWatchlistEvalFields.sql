-- ============================================================
-- 075 关注列表扩展测评字段
-- 涉及表：watchlist
-- 用途：股票测评后加入关注时落库 DK/BOLL 与 AI 结论
-- ============================================================

-- dk_status
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'watchlist' AND COLUMN_NAME = 'dk_status'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE watchlist ADD COLUMN dk_status VARCHAR(8) DEFAULT NULL COMMENT ''DK状态（D/K）'' AFTER note',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- boll_status
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'watchlist' AND COLUMN_NAME = 'boll_status'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE watchlist ADD COLUMN boll_status VARCHAR(16) DEFAULT NULL COMMENT ''BOLL指标（上区/下区/持续突破/持续下跌）'' AFTER dk_status',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ai_summary
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'watchlist' AND COLUMN_NAME = 'ai_summary'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE watchlist ADD COLUMN ai_summary TEXT DEFAULT NULL COMMENT ''AI结论摘要'' AFTER boll_status',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ai_raw
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'watchlist' AND COLUMN_NAME = 'ai_raw'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE watchlist ADD COLUMN ai_raw MEDIUMTEXT DEFAULT NULL COMMENT ''AI原始回复'' AFTER ai_summary',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- evaluated_at
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'watchlist' AND COLUMN_NAME = 'evaluated_at'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE watchlist ADD COLUMN evaluated_at DATETIME DEFAULT NULL COMMENT ''测评时间'' AFTER ai_raw',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
