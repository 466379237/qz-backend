-- ============================================================
-- 174: stock_pool 库级唯一约束（M2 写节点并发兜底）
--
-- 背景：写节点此前是「读-判-写」判重，两个不同 run 并发写同一 (user_id, stock_code)
--       时仍可能双插。这里补库级唯一约束，让并发落在 ON DUPLICATE KEY UPDATE 上。
--
-- 软删语义（同 171 scheduled_ai_runs 的坑）：MySQL 唯一索引把多个 NULL 视为互不相等，
-- 若直接对 deleted_at 建唯一键，软删后仍会互相冲突/或完全不去重。因此用 STORED 生成列：
--   active_uniq_key = deleted_at IS NULL ? "user_id:stock_code" : NULL
-- 有效行取值唯一 → 被唯一索引约束；软删行恒为 NULL → 不参与去重，历史数据可保留多条。
--
-- 幂等：重复执行由 src/migrate.ts 按 1060（列已存在）/1061（索引已存在）跳过。
-- ============================================================

ALTER TABLE stock_pool
  ADD COLUMN active_uniq_key VARCHAR(64)
    GENERATED ALWAYS AS (
      CASE WHEN deleted_at IS NULL THEN CONCAT(user_id, ':', stock_code) ELSE NULL END
    ) STORED COMMENT '有效行唯一键（user_id:stock_code；软删为 NULL 不参与去重）';

ALTER TABLE stock_pool
  ADD UNIQUE KEY uk_stock_pool_active_user_code (active_uniq_key);
