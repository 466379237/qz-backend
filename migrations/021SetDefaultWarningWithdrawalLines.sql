-- ============================================================
-- 迁移脚本 021: 为股池表中 warning_line / withdrawal_line 为空的记录补全默认值
-- 默认值：警戒线 4.00%，撤离线 8.00%（与 stop_loss_configs 表默认值一致）
-- ============================================================

UPDATE stock_pool
SET warning_line = 4.00, withdrawal_line = 8.00
WHERE (warning_line IS NULL OR withdrawal_line IS NULL) AND deleted_at IS NULL;

SELECT CONCAT('已更新 ', ROW_COUNT(), ' 条股池记录的警戒线和撤离线') AS result;
