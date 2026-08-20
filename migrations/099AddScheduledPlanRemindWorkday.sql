-- ============================================================
-- 099 定时计划：提前一个工作日提醒
-- 仅在 MONTHLY 周期生效：到期日前一个工作日生成提醒计划
-- ============================================================

ALTER TABLE scheduled_plans
  ADD COLUMN remind_workday_before TINYINT(1) NOT NULL DEFAULT 0
  COMMENT '是否提前一个工作日提醒（仅 MONTHLY 生效）' AFTER run_time;
