-- 迁移 053：weekly_plans 表新增完成度字段
-- 用于记录"未达到"目标时的计划执行程度（0-100）
-- "是否达到目标"为必填项；选择"未达到"时 completion_rate 必填

ALTER TABLE weekly_plans
  ADD COLUMN completion_rate INT NULL COMMENT '完成度(0-100)，未达到目标时必填' AFTER target_reached;
