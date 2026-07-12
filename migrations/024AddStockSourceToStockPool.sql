-- ============================================================
-- 迁移脚本 024: 给 stock_pool 表添加 stock_source 列
-- 股票来源使用数据字典 stock_source（自选/北向大师/乘风而上/早盘之星）
-- ============================================================

ALTER TABLE stock_pool
  ADD COLUMN stock_source VARCHAR(32) DEFAULT NULL COMMENT '股票来源（数据字典：stock_source）'
  AFTER note;
