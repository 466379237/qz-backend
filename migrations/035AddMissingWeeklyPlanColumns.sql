-- 补全 weekly_plans 表缺失列（对应 Drizzle Schema 定义但从未迁移）
-- 逐列独立 ALTER：配合 migrate.ts 的 perStatement 幂等，避免与 029 重叠列导致整条语句失败
ALTER TABLE weekly_plans ADD COLUMN plan_year      INT            COMMENT '计划年份';
ALTER TABLE weekly_plans ADD COLUMN plan_month     INT            COMMENT '计划月份';
ALTER TABLE weekly_plans ADD COLUMN plan_date      DATE           COMMENT '计划日期';
ALTER TABLE weekly_plans ADD COLUMN target_reached TINYINT        COMMENT '目标是否达成';
ALTER TABLE weekly_plans ADD COLUMN actual_price   DECIMAL(10, 3) COMMENT '实际成交价格';
ALTER TABLE weekly_plans ADD COLUMN review_note    TEXT           COMMENT '复盘备注';
ALTER TABLE weekly_plans ADD COLUMN reviewed_at    DATETIME       COMMENT '复盘时间';
