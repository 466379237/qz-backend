-- ============================================================
-- 迁移脚本 063: 给 trading_rounds 表添加 stock_source 列
-- 用于按股票来源统计历史结束轮次的盈亏
-- ============================================================

ALTER TABLE trading_rounds
  ADD COLUMN stock_source VARCHAR(32) DEFAULT NULL
  COMMENT '股票来源（数据字典：stock_source，开仓时从 stock_pool 同步）'
  AFTER stock_name;

-- 回填：用 stock_pool 当前 stock_source 回填已有 trading_rounds 记录
-- 同一股票来源可能在中途被修改，回填时取 stock_pool 最新值
UPDATE trading_rounds r
  LEFT JOIN stock_pool p
    ON r.stock_code = p.stock_code
   AND p.deleted_at IS NULL
SET r.stock_source = p.stock_source
WHERE r.stock_source IS NULL;
