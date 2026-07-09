-- ============================================================
-- 迁移脚本 017: holding_snapshots 表新增 batch_id，snapshot_date 改为 DATETIME
-- 功能：
--   1. 新增 batch_id 列标识每次上传批次
--   2. snapshot_date 从 DATE 改为 DATETIME
--   3. 移除唯一约束 uk_snapshot_stock，允许多条同一天记录
--   4. 为 batch_id 加索引
-- ============================================================

-- 1. 添加 batch_id 列（标识每次上传批次）
ALTER TABLE holding_snapshots
  ADD COLUMN batch_id VARCHAR(20) NOT NULL DEFAULT '' COMMENT '上传批次ID(yyyyMMddHHmmss)' AFTER id;

-- 2. snapshot_date 从 DATE 改为 DATETIME
ALTER TABLE holding_snapshots
  MODIFY COLUMN snapshot_date DATETIME NOT NULL COMMENT '快照时间（上传时间，精确到秒）';

-- 3. 移除唯一约束，允许多条同一天记录
ALTER TABLE holding_snapshots
  DROP INDEX uk_snapshot_stock;

-- 4. 为 batch_id 加索引（方便按批次查询和删除）
ALTER TABLE holding_snapshots
  ADD INDEX idx_batch_id (batch_id);
