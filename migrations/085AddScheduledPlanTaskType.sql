-- ============================================================
-- 085 定时计划：任务类型 + 执行时刻 + WORKDAY
-- task_type: PLAN（写周计划）/ HOTSPOT_REFRESH（刷新热点）
-- run_time: HH:mm，可空
-- ============================================================

ALTER TABLE scheduled_plans
  ADD COLUMN task_type VARCHAR(32) NOT NULL DEFAULT 'PLAN' COMMENT 'PLAN / HOTSPOT_REFRESH' AFTER enabled,
  ADD COLUMN run_time VARCHAR(5) NULL COMMENT '执行时刻 HH:mm，可空' AFTER recur_value;
