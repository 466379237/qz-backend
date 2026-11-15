-- 207 移除备忘录完成状态
-- 备忘录改为纯留存记录，不再区分完成/未完成

ALTER TABLE memos DROP INDEX idx_memos_user_done;
ALTER TABLE memos DROP COLUMN is_done;
