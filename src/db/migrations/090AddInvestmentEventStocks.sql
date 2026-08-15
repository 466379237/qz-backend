-- ============================================================
-- 090AddInvestmentEventStocks.sql
-- 关注事件-股票关联表：事件与股票（含 ETF/可转债）建立持久化关联
-- 参照 concept_board_stocks 关联表模式；source 区分 MANUAL 手动 / AI 自动
-- ============================================================

CREATE TABLE IF NOT EXISTS investment_event_stocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  event_id BIGINT NOT NULL COMMENT '关联 investment_events.id',
  user_id BIGINT NOT NULL COMMENT '所属用户ID',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码（股票/ETF/可转债统一6位）',
  stock_name VARCHAR(32) NOT NULL DEFAULT '' COMMENT '证券名称',
  impact VARCHAR(16) DEFAULT '' COMMENT '影响方向：利好/利空/中性',
  reason TEXT COMMENT '关联理由',
  source VARCHAR(16) NOT NULL DEFAULT 'MANUAL' COMMENT '来源：MANUAL手动 / AI自动',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_event (event_id),
  KEY idx_stock (user_id, stock_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='关注事件-股票关联表';
