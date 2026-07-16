-- ============================================================
-- 迁移脚本 027: 股池表新增网格交易、交易策略、锁定字段
-- 功能：
--   1. 添加 grid_trading 网格交易策略值
--   2. 添加 trading_strategy 交易策略值
--   3. 添加 stock_lock 股票锁定数量（与金额锁定二选一）
--   4. 添加 amount_lock 金额锁定（与股票锁定二选一）
--   5. 添加 remark 欠缺备注（上传后自动生成）
-- ============================================================

-- 1. 网格交易策略值（数据字典：grid_trading）
ALTER TABLE stock_pool
  ADD COLUMN grid_trading VARCHAR(32) DEFAULT NULL COMMENT '网格交易策略值（数据字典：grid_trading）' AFTER stock_source;

-- 2. 交易策略值（数据字典：trading_strategy）
ALTER TABLE stock_pool
  ADD COLUMN trading_strategy VARCHAR(32) DEFAULT NULL COMMENT '交易策略值（数据字典：trading_strategy）' AFTER grid_trading;

-- 3. 股票锁定数量
ALTER TABLE stock_pool
  ADD COLUMN stock_lock INT DEFAULT NULL COMMENT '股票锁定数量（与金额锁定二选一）' AFTER trading_strategy;

-- 4. 金额锁定
ALTER TABLE stock_pool
  ADD COLUMN amount_lock DECIMAL(14,2) DEFAULT NULL COMMENT '金额锁定（与股票锁定二选一）' AFTER stock_lock;

-- 5. 欠缺备注（锁定检查后自动生成）
ALTER TABLE stock_pool
  ADD COLUMN remark VARCHAR(255) DEFAULT NULL COMMENT '欠缺备注：锁定检查后自动生成的提示信息' AFTER amount_lock;
