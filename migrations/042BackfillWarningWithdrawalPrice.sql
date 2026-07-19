-- ============================================================
-- 迁移脚本 042: 回填已有数据的警戒价格和撤离价格
-- ============================================================

-- 1. 回填 stock_pool 表
UPDATE stock_pool
SET
  warning_price = ROUND(highest_price * (100 - COALESCE(warning_line, 4)) / 100, 3),
  withdrawal_price = ROUND(highest_price * (100 - COALESCE(withdrawal_line, 8)) / 100, 3)
WHERE
  highest_price IS NOT NULL
  AND highest_price > 0
  AND (warning_price IS NULL OR withdrawal_price IS NULL);

-- 2. 回填 holding_snapshots 表
UPDATE holding_snapshots
SET
  warning_price = ROUND(highest_price * (100 - COALESCE(warning_line, 4)) / 100, 3),
  withdrawal_price = ROUND(highest_price * (100 - COALESCE(withdrawal_line, 8)) / 100, 3)
WHERE
  highest_price IS NOT NULL
  AND highest_price > 0
  AND (warning_price IS NULL OR withdrawal_price IS NULL);
