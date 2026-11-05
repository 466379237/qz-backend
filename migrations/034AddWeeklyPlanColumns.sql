-- weekly_plans 表新增 PlanFormDialog 相关列
ALTER TABLE weekly_plans
  ADD COLUMN priority   INT       DEFAULT 2       NOT NULL  COMMENT '优先级 1=高 2=中 3=低',
  ADD COLUMN content    TEXT                                    COMMENT '计划详细内容',
  ADD COLUMN color      VARCHAR(10) DEFAULT '#409eff' NOT NULL COMMENT '颜色 hex';
