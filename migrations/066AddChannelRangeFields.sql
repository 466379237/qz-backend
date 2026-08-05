-- ============================================================
-- 迁移脚本 066: stock_pool 新增渠道商价格字段
-- 当股票来源为渠道商（非自选）时，记录渠道商给出的参考信息
-- ============================================================

ALTER TABLE stock_pool
  ADD COLUMN channel_buy_range VARCHAR(64) DEFAULT NULL
    COMMENT '渠道商调入价格区间（如 10.50-12.80）' AFTER stock_source,
  ADD COLUMN channel_stop_loss_range VARCHAR(64) DEFAULT NULL
    COMMENT '渠道商建议止损区间（如 9.50-10.00）' AFTER channel_buy_range,
  ADD COLUMN channel_position VARCHAR(32) DEFAULT NULL
    COMMENT '渠道商建议仓位（如 30%）' AFTER channel_stop_loss_range;
