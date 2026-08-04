-- ============================================================
-- 迁移脚本 064: 创建被清零持仓历史表 cleared_holdings_history
-- 记录快照清零时被覆盖的持仓状态（来源/数量/成本/盈亏），用于统计历史盈亏
-- ============================================================

CREATE TABLE IF NOT EXISTS cleared_holdings_history (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  -- 股票信息
  stock_code VARCHAR(10) NOT NULL COMMENT '股票代码',
  stock_name VARCHAR(32) NOT NULL COMMENT '股票名称',
  stock_source VARCHAR(32) DEFAULT NULL COMMENT '清零前股票来源（数据字典：stock_source，快照无法恢复时为空）',
  -- 清零前持仓状态
  quantity INT DEFAULT 0 COMMENT '清零前持仓数量',
  cost_price DECIMAL(10,3) DEFAULT NULL COMMENT '清零前成本价',
  latest_price DECIMAL(10,3) DEFAULT NULL COMMENT '清零前最新价',
  market_value DECIMAL(14,2) DEFAULT NULL COMMENT '清零前市值',
  total_cost DECIMAL(14,2) DEFAULT NULL COMMENT '清零前成本总额',
  unrealized_pnl DECIMAL(14,2) DEFAULT NULL COMMENT '清零前未实现盈亏',
  pnl_ratio DECIMAL(8,2) DEFAULT NULL COMMENT '清零前盈亏率(%)',
  highest_profit DECIMAL(14,2) DEFAULT NULL COMMENT '本轮最高盈利',
  current_drawdown DECIMAL(8,2) DEFAULT NULL COMMENT '当前跌落(%)',
  -- 清零事件信息
  round_number INT DEFAULT NULL COMMENT '清零前轮次号（stock_pool.version，历史回填无法恢复时为空）',
  close_date DATETIME NOT NULL COMMENT '清零时间（快照上传/批次删除时间）',
  batch_id VARCHAR(20) DEFAULT NULL COMMENT '触发清零的批次ID',
  reason VARCHAR(32) NOT NULL COMMENT '清零原因：UPLOAD_NOT_INCLUDED-上传未包含 / BATCH_DELETED-批次删除',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME DEFAULT NULL,
  KEY idx_stock_code (stock_code),
  KEY idx_stock_source (stock_source),
  KEY idx_close_date (close_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='被清零持仓历史表（记录快照清零时的持仓状态快照）';

-- ============================================================
-- 回填历史数据：从 holding_snapshots 推断过去的清零事件
-- 清零事件 = holding_snapshots 中 quantity=0 的记录（handleUnuploadedStocks 插入）
-- 清零前状态 = 该股票在清零快照之前的最后一笔 quantity>0 快照
-- 注意：快照表无 stock_source/version 字段，回填时置空
-- ============================================================

INSERT INTO cleared_holdings_history (
  uuid, stock_code, stock_name, stock_source, quantity, cost_price, latest_price,
  market_value, total_cost, unrealized_pnl, pnl_ratio, highest_profit, current_drawdown,
  round_number, close_date, batch_id, reason, created_at, updated_at
)
SELECT
  UUID(), c.stock_code, c.stock_name, NULL,
  prev.quantity, prev.cost_price, prev.latest_price, prev.market_value, prev.total_cost,
  prev.unrealized_pnl, prev.pnl_ratio, prev.highest_profit, prev.current_drawdown,
  NULL, c.snapshot_date, c.batch_id, 'UPLOAD_NOT_INCLUDED', NOW(), NOW()
FROM holding_snapshots c
JOIN (
  -- 对每个清零事件（quantity=0 快照），找到该股票在此之前最后一笔 quantity>0 快照的 id
  SELECT
    s.id AS cleared_snap_id,
    s.stock_code,
    (SELECT t.id FROM holding_snapshots t
     WHERE t.stock_code = s.stock_code AND t.quantity > 0
       AND (t.snapshot_date < s.snapshot_date OR (t.snapshot_date = s.snapshot_date AND t.id < s.id))
     ORDER BY t.snapshot_date DESC, t.id DESC
     LIMIT 1) AS prev_snap_id
  FROM holding_snapshots s
  WHERE s.quantity = 0
) matched
  ON matched.cleared_snap_id = c.id
JOIN holding_snapshots prev ON prev.id = matched.prev_snap_id
WHERE c.quantity = 0;
