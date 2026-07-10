ALTER TABLE stock_pool
  ADD COLUMN version INT DEFAULT 0 COMMENT '持有轮次版本号，每次持仓数量归零时自增1';

-- 存量数据统一设为版本0（当前活跃轮次）
UPDATE stock_pool SET version = 0 WHERE version IS NULL;
