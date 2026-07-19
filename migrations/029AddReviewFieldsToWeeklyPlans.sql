-- 迁移 029：weekly_plans 表添加复盘相关字段
-- 1. 添加复盘字段：target_reached, actual_price, review_note, reviewed_at
-- 2. 修改 week_start_date/week_end_date 为可空（支持按月计划）
-- 3. 添加 plan_date 字段（支持单日计划）

ALTER TABLE weekly_plans 
  ADD COLUMN target_reached TINYINT(1) NULL COMMENT '是否达到目标价（复盘）' AFTER executed_at,
  ADD COLUMN actual_price DECIMAL(10,3) NULL COMMENT '实际成交价格（复盘）' AFTER target_reached,
  ADD COLUMN review_note TEXT NULL COMMENT '复盘备注' AFTER actual_price,
  ADD COLUMN reviewed_at DATETIME NULL COMMENT '复盘时间' AFTER review_note,
  ADD COLUMN plan_date DATE NULL COMMENT '计划日期（单日计划）' AFTER week_end_date,
  MODIFY COLUMN week_start_date DATE NULL,
  MODIFY COLUMN week_end_date DATE NULL;
