-- 251: 关注股票分类收敛（5 维 → 4 类）
-- 背景：
--   原 status = WATCHING / HOLDING / PAST_HOLDING，另有 watch_level = ACTIVE / NORMAL / CAUTION，
--   两套状态语义重叠，前端同时出现「关注状态 + 关注级别」两个筛选。
-- 目标：
--   用户可见 4 类：WATCHING 关注中 / HOLDING 持有 / EXITED 已退出 / STOP_LOSS_BREAK 止损破位；
--   其中停损破位由 watch_tag 派生，不再单独占用 status；级别字段完全移除。
-- 说明：
--   1) 先备份关键列，便于回滚；
--   2) 先迁移数据再收紧枚举，避免 ALTER 把 PAST_HOLDING 变成空串；
--   3) 积分自动退出（原 deleted_by='auto_score' 软删除）恢复为可见的 EXITED；
--   4) 手动删除（deleted_by='user'）保持隐藏。

CREATE TABLE IF NOT EXISTS watchlist_bak_251 AS
SELECT id, user_id, stock_code, stock_name, status, watch_level, watch_score, watch_tag,
       deleted_at, deleted_by, created_at, updated_at
FROM watchlist;

-- 旧「过去持有」并入关注中（已清仓但仍关注）
UPDATE watchlist SET status = 'WATCHING' WHERE status = 'PAST_HOLDING';

-- 收紧 status 枚举：删除 PAST_HOLDING，新增 EXITED
ALTER TABLE watchlist
  MODIFY COLUMN status ENUM('WATCHING','HOLDING','EXITED') NOT NULL DEFAULT 'WATCHING'
  COMMENT '关注状态：WATCHING关注中 / HOLDING持有 / EXITED积分自动退出';

-- 原自动退出是软删除，恢复为可见的 EXITED（手动删除不动）
UPDATE watchlist
SET status = 'EXITED', deleted_at = NULL, deleted_by = NULL
WHERE deleted_at IS NOT NULL AND deleted_by = 'auto_score';

-- 关注级别完全移除
ALTER TABLE watchlist DROP COLUMN watch_level;
