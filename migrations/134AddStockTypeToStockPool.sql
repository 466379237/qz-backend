-- ============================================================
-- 迁移脚本 134: 给 stock_pool 表添加 stock_type 列
-- 股票类型使用数据字典 stock_type（普通股票/主力股票）
-- 默认 'NORMAL'（普通股票），存量数据全部视为普通股票
-- ============================================================

ALTER TABLE stock_pool
  ADD COLUMN stock_type VARCHAR(16) DEFAULT 'NORMAL' COMMENT '股票类型（数据字典：stock_type，NORMAL普通股票/MAIN主力股票）'
  AFTER stock_status;
