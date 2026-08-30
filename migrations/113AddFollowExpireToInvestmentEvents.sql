-- ============================================================
-- 113之后的新增迁移：关注事件新增持续关注到期时间
-- 迁移编号：113
-- ============================================================

ALTER TABLE investment_events
    ADD COLUMN follow_expire_at DATETIME NULL COMMENT '关注到期时间(NULL=不限期)' AFTER followed_at;

-- 存量回填：未删除且非「不关注」的事件默认按 1 个月关注期限
UPDATE investment_events
SET follow_expire_at = DATE_ADD(followed_at, INTERVAL 1 MONTH)
WHERE follow_expire_at IS NULL
  AND deleted_at IS NULL
  AND status != 'IGNORED';
