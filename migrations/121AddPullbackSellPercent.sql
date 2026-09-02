-- ============================================================
-- 120之后的新增迁移：止盈止损新增回落卖出百分比字段
-- 迁移编号：121
-- ============================================================

ALTER TABLE stock_pool
    ADD COLUMN pullback_sell_percent DECIMAL(10,2) NULL COMMENT '止盈止损-回落卖出百分比(%)' AFTER is_pullback_sell;
