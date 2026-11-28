-- ============================================================
-- 233 统一周/月复盘：weekly_analysis_runs 增加 period 列
-- 周/月共用同一张表同一套存储规范，靠 period 区分（week/month）。
-- 判重口径升级为 (user_id, plan_date, period)：同日周/月各一份互不覆盖。
-- 表名保留历史命名，承载周/月两类复盘。
-- ============================================================

ALTER TABLE weekly_analysis_runs
  ADD COLUMN period VARCHAR(8) NOT NULL DEFAULT 'week' COMMENT '复盘周期 week=周复盘 / month=月复盘' AFTER source;

-- 存量行默认 period='week'（DEFAULT 已回填）；复合唯一键保证同日同周期一份
ALTER TABLE weekly_analysis_runs
  ADD UNIQUE KEY uk_user_date_period (user_id, plan_date, period);