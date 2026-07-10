ALTER TABLE holding_snapshots
  ADD COLUMN highest_profit DECIMAL(14,2) COMMENT '最高盈利',
  ADD COLUMN current_drawdown DECIMAL(8,2) COMMENT '当前跌落(%)',
  ADD COLUMN highest_price DECIMAL(10,3) COMMENT '最高价',
  ADD COLUMN warning_line DECIMAL(5,2) COMMENT '警戒线(%)',
  ADD COLUMN withdrawal_line DECIMAL(5,2) COMMENT '撤离线(%)',
  ADD COLUMN stock_status VARCHAR(16) COMMENT '持股状态',
  ADD COLUMN danger_level VARCHAR(16) COMMENT '危险等级';
