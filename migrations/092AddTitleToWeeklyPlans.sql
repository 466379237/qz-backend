-- 迁移 092：weekly_plans 表添加 title 字段
-- 计划标题（可选，默认取股票名），用于支持无具体股票的计划（如仓位控制）

ALTER TABLE weekly_plans
  ADD COLUMN title VARCHAR(128) DEFAULT NULL COMMENT '计划标题（可选，默认取股票名）'
  AFTER stock_name;

-- 为历史数据填充标题（使用 stock_name 作为默认值）
UPDATE weekly_plans SET title = stock_name WHERE title IS NULL AND stock_name != '';
