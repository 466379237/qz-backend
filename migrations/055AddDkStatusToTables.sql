-- ============================================================
-- 055 为三张表新增 dk_status 字段
-- 涉及表：stock_pool / holding_snapshots / review_holdings
-- 用途：DK状态作为每日历史记录，贯穿三张表
--   - stock_pool：策略配置主存储（用户编辑）
--   - holding_snapshots：每日上传快照时从 stock_pool 读取并记录
--   - review_holdings：创建复盘时从快照复制 + 完成复盘时固化
-- 字典：dk_status（D状态='D' / K状态='K'）
-- ============================================================

-- 1. stock_pool：策略配置主存储
ALTER TABLE stock_pool
  ADD COLUMN dk_status VARCHAR(16) DEFAULT NULL COMMENT 'DK状态（D/K，用户在策略配置中设置）';

-- 2. holding_snapshots：每日上传快照时从 stock_pool 读取并记录
ALTER TABLE holding_snapshots
  ADD COLUMN dk_status VARCHAR(16) DEFAULT NULL COMMENT 'DK状态（上传快照时从stock_pool快照）';

-- 3. review_holdings：创建复盘时从 holding_snapshots 复制 + 完成复盘时固化
ALTER TABLE review_holdings
  ADD COLUMN dk_status VARCHAR(16) DEFAULT NULL COMMENT 'DK状态（创建复盘时从快照复制，完成复盘时固化）';
