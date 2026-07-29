-- 多天计划支持：新增 group_id 和 plan_end_date 字段
-- group_id：多天计划组ID（UUID），单日计划为 NULL
-- plan_end_date：多天计划结束日期（含），单日计划为 NULL
ALTER TABLE weekly_plans
  ADD COLUMN group_id VARCHAR(36) NULL COMMENT '多天计划组ID（UUID），单日计划为NULL',
  ADD COLUMN plan_end_date DATE NULL COMMENT '多天计划结束日期（含），单日计划为NULL';

-- 为 group_id 建索引，便于批量查询/更新/删除
CREATE INDEX idx_weekly_plans_group_id ON weekly_plans(group_id);

-- 股票字段在表结构层已允许 NULL，但历史控制器层强制非空
-- 本次将历史 stockCode/stockName 为 NULL 的数据补为空字符串，便于后续非必填改造
UPDATE weekly_plans SET stock_code = '' WHERE stock_code IS NULL;
UPDATE weekly_plans SET stock_name = '' WHERE stock_name IS NULL;
