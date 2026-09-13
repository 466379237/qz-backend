-- ============================================================
-- 迁移脚本 137: sector_ma38_score 新增板块K线序列列 kline_json
-- 用途：点击板块名称弹窗展示K线+3日/8日均线，从库读取K线序列
-- ============================================================

ALTER TABLE `sector_ma38_score`
  ADD COLUMN `kline_json` JSON DEFAULT NULL COMMENT '板块日K序列json' AFTER `diff_pct`;