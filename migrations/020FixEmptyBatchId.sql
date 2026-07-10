-- ============================================================
-- 迁移脚本 020: 为 holding_snapshots 表中 batch_id 为空的旧记录补全批次ID
-- 功能：基于每行记录的 created_at 时间生成 batch_id
-- 背景：迁移 017 新增 batch_id 列时默认值为 ''，导致旧记录 batch_id 为空
--       前端无法对空 batch_id 执行查看详情和删除操作
-- ============================================================

-- 为 batch_id = '' 的记录基于 created_at 生成 batchId
UPDATE holding_snapshots 
SET batch_id = DATE_FORMAT(
  COALESCE(created_at, snapshot_date, NOW()), 
  '%Y%m%d%H%i%s'
)
WHERE batch_id = '' OR batch_id IS NULL;

-- 确认更新结果
SELECT CONCAT('已更新 ', ROW_COUNT(), ' 条记录的 batch_id') AS result;
