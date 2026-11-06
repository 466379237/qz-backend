-- 171: scheduled_ai_runs 同日唯一约束（软删感知），修复 service 层「同日判重」的 check-then-act 并发双写
-- 方案：生成列 active_uniq_key —— 未删除行 = user_id:rule_id:plan_date，已软删行 = NULL
--      唯一索引只约束 active_uniq_key 非 NULL 的行；MySQL 唯一索引允许多个 NULL，
--      因此软删行不参与唯一性，既保留历史记录，又保证同一 (user, rule, date) 最多一条有效行。
-- 幂等：重复执行时 ADD COLUMN/ADD INDEX 返回 1060/1061，由 migrate.ts 与 p0 脚本按「已存在」跳过。
ALTER TABLE scheduled_ai_runs
  ADD COLUMN active_uniq_key VARCHAR(128)
    GENERATED ALWAYS AS (
      CASE WHEN deleted_at IS NULL
           THEN CONCAT(user_id, ':', rule_id, ':', CAST(plan_date AS CHAR))
           ELSE NULL END
    ) STORED;

ALTER TABLE scheduled_ai_runs
  ADD UNIQUE KEY uk_scheduled_ai_runs_active (active_uniq_key);
