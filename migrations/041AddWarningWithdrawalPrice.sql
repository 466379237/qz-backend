-- ============================================================
-- 迁移脚本 041: 股池表 + 快照表 新增警戒价格和撤离价格
-- ============================================================

-- 1. stock_pool 表新增字段
ALTER TABLE stock_pool
  ADD COLUMN warning_price DECIMAL(10,3) DEFAULT NULL COMMENT '警戒价格（highestPrice * (100 - warningLine) / 100）' AFTER withdrawal_line;

ALTER TABLE stock_pool
  ADD COLUMN withdrawal_price DECIMAL(10,3) DEFAULT NULL COMMENT '撤离价格（highestPrice * (100 - withdrawalLine) / 100）' AFTER warning_price;

-- 2. holding_snapshots 表新增字段（历史追溯）
ALTER TABLE holding_snapshots
  ADD COLUMN warning_price DECIMAL(10,3) DEFAULT NULL COMMENT '警戒价格（highestPrice * (100 - warningLine) / 100）' AFTER withdrawal_line;

ALTER TABLE holding_snapshots
  ADD COLUMN withdrawal_price DECIMAL(10,3) DEFAULT NULL COMMENT '撤离价格（highestPrice * (100 - withdrawalLine) / 100）' AFTER warning_price;
