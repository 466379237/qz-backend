-- ============================================================
-- 迁移脚本 146: 首页网格交易监控字段
-- 功能：给 stock_pool 新增「即将买入/卖出价、监控最新价、买入/卖出触发标记、最后检查时间」
--       每 1 分钟的定时 Job 会把当前持仓且配置网格的股票的这两个目标价准确落库，
--       并把实时价与两者的价差比对结果（触发标记）一并持久化，供首页监控卡片展示。
-- 幂等：重复执行相同 ALTER ADD COLUMN 会因列已存在而报错，由 migrate.ts 的 try/catch 静默跳过。
-- ============================================================

ALTER TABLE stock_pool
  ADD COLUMN grid_next_buy_price  DECIMAL(10,3) NULL COMMENT '网格交易-即将买入价',
  ADD COLUMN grid_next_sell_price DECIMAL(10,3) NULL COMMENT '网格交易-即将卖出价',
  ADD COLUMN grid_monitor_price   DECIMAL(10,3) NULL COMMENT '网格监控-最新价',
  ADD COLUMN grid_monitor_buy_trigger  TINYINT(1) NULL DEFAULT 0 COMMENT '网格监控-买入触发标记(价差<=0.5%)',
  ADD COLUMN grid_monitor_sell_trigger TINYINT(1) NULL DEFAULT 0 COMMENT '网格监控-卖出触发标记(价差<=0.5%)',
  ADD COLUMN grid_monitor_at DATETIME NULL COMMENT '网格监控-最后检查时间';