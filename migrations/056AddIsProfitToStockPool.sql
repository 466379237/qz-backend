-- ============================================================
-- 056 新增"是否盈利"字段到 stock_pool
-- 涉及表：stock_pool
-- 用途：显式标记股票当前是否处于盈利模式（highestProfit >= profit_buffer_threshold）
--       替代前端从 warningPrice 反推模式的间接判定方式
-- 默认值：false（否）
-- ============================================================

ALTER TABLE stock_pool ADD COLUMN is_profit TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否盈利：1=是, 0=否';