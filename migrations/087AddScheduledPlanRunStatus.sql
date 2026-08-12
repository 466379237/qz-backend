-- ============================================================
-- 087 定时计划：今日执行状态（与调度分离）
-- run_status: PENDING=未执行 DONE=已执行（仅控制当日定时触发）
-- status_date: 状态所属自然日，跨日懒重置
-- ============================================================

ALTER TABLE scheduled_plans
  ADD COLUMN run_status VARCHAR(16) NOT NULL DEFAULT 'PENDING'
    COMMENT 'PENDING=未执行 DONE=已执行（仅控制当日定时触发）' AFTER last_run_date,
  ADD COLUMN status_date DATE NULL
    COMMENT '状态所属自然日；跨日扫描时懒重置为 PENDING' AFTER run_status;
