-- 持仓快照表：每天上传的持仓数据历史记录
CREATE TABLE IF NOT EXISTS holding_snapshots (
  id              BIGINT AUTO_INCREMENT PRIMARY KEY,
  snapshot_date   DATE NOT NULL COMMENT '快照日期（上传日期）',
  stock_code      VARCHAR(10) NOT NULL COMMENT '证券代码',
  stock_name      VARCHAR(32) NOT NULL COMMENT '证券名称',
  quantity        INT NOT NULL COMMENT '持仓数量',
  latest_price    DECIMAL(10,3) NOT NULL COMMENT '最新价格',
  cost_price      DECIMAL(10,3) NOT NULL COMMENT '成本价',
  market_value    DECIMAL(14,2) NOT NULL COMMENT '市值',
  total_cost      DECIMAL(14,2) NOT NULL COMMENT '成本总额',
  unrealized_pnl  DECIMAL(14,2) NOT NULL COMMENT '盈亏金额',
  pnl_ratio       DECIMAL(8,2) NOT NULL COMMENT '盈亏率（百分比）',
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
  UNIQUE KEY uk_snapshot_stock (snapshot_date, stock_code)
) COMMENT='持仓快照表 - 每天上传的持仓数据历史记录';
