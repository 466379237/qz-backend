-- 补全 weekly_plans 表缺失列（对应 Drizzle Schema 定义但从未迁移）
ALTER TABLE weekly_plans
  ADD COLUMN plan_year       INT                                       COMMENT '计划年份',
  ADD COLUMN plan_month      INT                                       COMMENT '计划月份',
  ADD COLUMN plan_date       DATE                                      COMMENT '计划日期',
  ADD COLUMN target_reached  TINYINT                                   COMMENT '目标是否达成',
  ADD COLUMN actual_price    DECIMAL(10, 3)                            COMMENT '实际成交价格',
  ADD COLUMN review_note     TEXT                                      COMMENT '复盘备注',
  ADD COLUMN reviewed_at     DATETIME                                  COMMENT '复盘时间';
