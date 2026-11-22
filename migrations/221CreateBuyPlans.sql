-- ============================================================
-- 迁移 221: 个人复盘「买入计划 / 条件单」主表 buy_plans
--   口径：
--     1) 与 weekly_plans 完全独立：weekly_plans 是周计划/复盘计划，本表是「次日买入条件单」；
--     2) P0 只做记录 + 成交匹配，不做行情触发判定（quoteScheduler 无当日高低价）；
--        因此 trigger_type 只保留 PRICE_BELOW / PRICE_ABOVE；
--     3) 不建业务唯一键：软删后重建同参数计划会与唯一键永久冲突，
--        查重统一在服务层按 (user_id, stock_code, plan_date, PENDING, deleted_at IS NULL) 完成；
--     4) 基线不放在本表：基线是「用户 × 标的」的持续状态，见 222 stock_baselines。
-- 幂等性：CREATE TABLE IF NOT EXISTS，重复执行安全
-- ============================================================

CREATE TABLE IF NOT EXISTS buy_plans (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  user_id BIGINT NOT NULL COMMENT '所属用户ID（所有查询按此隔离）',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码（6 位）',
  stock_name VARCHAR(32) NOT NULL COMMENT '证券名称',
  security_type VARCHAR(16) NOT NULL DEFAULT 'STOCK' COMMENT 'STOCK/ETF/CB，决定 tick 与费用',
  review_id BIGINT NULL COMMENT '创建该计划的复盘 review_records.id',
  plan_date DATE NOT NULL COMMENT '计划创建日（复盘日 T）',
  valid_from DATE NOT NULL COMMENT '生效起始交易日（默认 nextTradingDay(plan_date)）',
  valid_until DATE NOT NULL COMMENT '生效截止交易日（含）',
  trigger_type VARCHAR(16) NOT NULL DEFAULT 'PRICE_BELOW' COMMENT 'PRICE_BELOW=低于触发 / PRICE_ABOVE=高于触发',
  trigger_price DECIMAL(10,3) NOT NULL COMMENT '条件价，须符合 tickOf(securityType)',
  plan_qty INT NOT NULL COMMENT '计划买入数量（STOCK 须 100 整数倍）',
  plan_amount DECIMAL(14,2) NULL COMMENT '计划金额（可选）',
  condition_status VARCHAR(16) NOT NULL DEFAULT 'PENDING' COMMENT 'PENDING/PARTIAL_FILLED/FILLED/CANCELLED',
  executed_qty INT NOT NULL DEFAULT 0 COMMENT '计划累计成交数量（由 operation_records 匹配）',
  execution_status VARCHAR(16) NOT NULL DEFAULT 'NO_FILL' COMMENT 'NO_FILL/PARTIAL/FULL/EXCEEDED/UNMATCHED',
  note VARCHAR(255) NULL COMMENT '备注',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by BIGINT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_bp_uuid (uuid),
  KEY idx_bp_user_stock (user_id, stock_code, plan_date),
  KEY idx_bp_user_status (user_id, condition_status, valid_from)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='个人复盘买入计划/条件单（P0 只记录与成交匹配，不判行情触发）';
