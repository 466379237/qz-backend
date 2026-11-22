-- ============================================================
-- 迁移 222: 股票基数表 stock_baselines
--   口径：
--     1) 基数 = 「用户 × 标的」的持续状态，不是某张买入计划的属性；
--     2) 首次成交数量默认为基数（无计划的新增股票 source=FIRST_TRADE；
--        上一复盘已持有的 source=CARRY；计划首次成交 source=PLAN_FILL；
--        手动指定 source=MANUAL；指定某笔做T source=T_RECORD）；
--     3) 正T/倒T 不直接改基数，检测时按未完成做T的 (open_qty - close_qty) 动态折算，
--        避免每次成交都改基数导致审计丢失与并发漂移；
--     4) 不软删：唯一键 (user_id, stock_code)，只原地更新，updated_at 作为审计。
-- 幂等性：CREATE TABLE IF NOT EXISTS，重复执行安全
-- ============================================================

CREATE TABLE IF NOT EXISTS stock_baselines (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  user_id BIGINT NOT NULL COMMENT '所属用户ID（所有查询按此隔离）',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码（6 位）',
  stock_name VARCHAR(32) NOT NULL COMMENT '证券名称',
  security_type VARCHAR(16) NOT NULL DEFAULT 'STOCK' COMMENT 'STOCK/ETF/CB',
  baseline_qty INT NOT NULL COMMENT '基数数量（首次成交数量或手动设定）',
  baseline_share_balance INT NOT NULL COMMENT '基数余额（增量判定的基线）',
  baseline_trade_date DATE NOT NULL COMMENT '基数对应的成交日',
  baseline_source VARCHAR(16) NOT NULL DEFAULT 'FIRST_TRADE' COMMENT 'FIRST_TRADE/CARRY/PLAN_FILL/MANUAL/T_RECORD',
  status VARCHAR(16) NOT NULL DEFAULT 'SET' COMMENT 'SET=有效 / BROKEN=基数不再适用',
  plan_id BIGINT NULL COMMENT '来源买入计划 buy_plans.id',
  note VARCHAR(255) NULL COMMENT '备注（手动转基数原因等）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_sb_uuid (uuid),
  UNIQUE KEY uk_sb_user_stock (user_id, stock_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股票基数（首次成交即基数，做T按未完成数量动态折算）';
