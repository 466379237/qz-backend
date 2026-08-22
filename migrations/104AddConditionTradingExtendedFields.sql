-- ============================================================
-- 088之后的新增迁移：条件交易字段扩展（止盈止损5字段 + 网格交易3字段）
-- 迁移编号：104
-- ============================================================

-- 1. 止盈止损组扩展字段
ALTER TABLE stock_pool
    ADD COLUMN stop_loss_base_price DECIMAL(10,3) NULL COMMENT '止盈止损-基准价' AFTER stop_profit_loss,
    ADD COLUMN take_profit_price   DECIMAL(10,3) NULL COMMENT '止盈止损-止盈价' AFTER stop_loss_base_price,
    ADD COLUMN is_pullback_sell   VARCHAR(8)   NULL COMMENT '止盈止损-是否回落卖出（YES/NO 数据字典：yes_no）' AFTER take_profit_price,
    ADD COLUMN stop_loss_price    DECIMAL(10,3) NULL COMMENT '止盈止损-止损价' AFTER is_pullback_sell,
    ADD COLUMN order_quantity     INT          NULL COMMENT '止盈止损-委托数量' AFTER stop_loss_price;

-- 2. 网格交易组扩展字段
ALTER TABLE stock_pool
    ADD COLUMN grid_base_price DECIMAL(10,3) NULL COMMENT '网格交易-基准价' AFTER grid_trading,
    ADD COLUMN grid_sell_qty  INT          NULL COMMENT '网格交易-卖出数量' AFTER grid_base_price,
    ADD COLUMN grid_buy_qty   INT          NULL COMMENT '网格交易-买入数量' AFTER grid_sell_qty;
