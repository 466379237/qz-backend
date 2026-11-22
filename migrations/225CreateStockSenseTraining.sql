-- ============================================================
-- 迁移 225: 股票股感训练（training_session / order / fill / trade / snapshot）
--   口径：
--     1) 一次训练 = 一只股票 + 一个连续交易区间，未来行情不得提前下发；
--     2) 建会话时把整段日K（含起始日前 8 根，≤500 根）快照进 bars_json，
--        之后不再请求外部行情，保证回放确定性（复权修正不会让历史重算变样）；
--     3) 条件单按 mode 分表字段存参数（trigger_params/action_params），
--        不使用 v1.0 的单一 trigger_price，否则网格/时间单无法表达；
--     4) 每次条件单成交写一条 training_fill（支撑网格多格），
--        所有成交（含手动）统一写 training_trade，统计只认 training_trade；
--     5) 删除会话只置 status=ENDED，不做物理删除，保留历史成绩。
-- 幂等性：CREATE TABLE IF NOT EXISTS，重复执行安全
-- ============================================================

CREATE TABLE IF NOT EXISTS training_session (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  user_id BIGINT NOT NULL COMMENT '所属用户ID（所有查询按此隔离）',
  stock_code VARCHAR(10) NOT NULL COMMENT '训练标的代码',
  stock_name VARCHAR(32) NOT NULL COMMENT '训练标的名称',
  start_date DATE NOT NULL COMMENT '区间第一个交易日',
  end_date DATE NOT NULL COMMENT '区间最后一个交易日（含）',
  cursor_date DATE NOT NULL COMMENT '当前已揭晓到的交易日，未来日期不得下发',
  initial_cash DECIMAL(14,2) NOT NULL COMMENT '期初资金',
  loss_limit DECIMAL(5,2) NOT NULL DEFAULT 30.00 COMMENT '最大亏损阈值（%）',
  cash DECIMAL(14,2) NOT NULL COMMENT '可用现金',
  position INT NOT NULL DEFAULT 0 COMMENT '总持仓股数',
  available_position INT NOT NULL DEFAULT 0 COMMENT 'T+1 后可卖股数',
  reserved_position INT NOT NULL DEFAULT 0 COMMENT '被卖出类条件单预留的股数',
  avg_cost DECIMAL(12,3) NOT NULL DEFAULT 0.000 COMMENT '加权平均成本（含买入费用）',
  peak_equity DECIMAL(14,2) NOT NULL COMMENT '历史峰值总资产（最大回撤基准）',
  max_drawdown DECIMAL(6,2) NOT NULL DEFAULT 0.00 COMMENT '最大回撤（%）',
  realized_pnl DECIMAL(14,2) NOT NULL DEFAULT 0.00 COMMENT '已实现盈亏累计',
  status VARCHAR(16) NOT NULL DEFAULT 'RUNNING' COMMENT 'RUNNING/ENDED',
  end_reason VARCHAR(128) NULL COMMENT '结束原因',
  bars_json LONGTEXT NOT NULL COMMENT '建会话时的日K快照（含 prevClose，≤500 根）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_ts_uuid (uuid),
  KEY idx_ts_user_status (user_id, status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股感训练会话';

CREATE TABLE IF NOT EXISTS training_order (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  session_id BIGINT NOT NULL COMMENT '所属训练会话',
  user_id BIGINT NOT NULL COMMENT '所属用户ID',
  mode VARCHAR(16) NOT NULL COMMENT 'grid/tp_sl/dip_buy/rise_sell/time/daily_change',
  side VARCHAR(8) NOT NULL DEFAULT 'buy' COMMENT 'buy/sell/both',
  qty_mode VARCHAR(8) NOT NULL DEFAULT 'fixed' COMMENT 'fixed/all',
  qty INT NOT NULL DEFAULT 0 COMMENT '委托股数（100 股整数倍）',
  trigger_params JSON NULL COMMENT '模式专属触发参数',
  action_params JSON NULL COMMENT '模式专属动作参数',
  fill_price_rule VARCHAR(64) NULL COMMENT '成交价规则说明',
  repeat_policy VARCHAR(8) NOT NULL DEFAULT 'once' COMMENT 'once/repeat',
  max_fills INT NOT NULL DEFAULT 1 COMMENT '最多成交次数',
  daily_fill_limit INT NOT NULL DEFAULT 1 COMMENT '每日成交上限',
  same_bar_policy VARCHAR(16) NOT NULL DEFAULT 'skip' COMMENT '同日冲突：skip/buy_first/sell_first',
  reserved_qty INT NOT NULL DEFAULT 0 COMMENT '已预留可卖股数',
  valid_days INT NOT NULL DEFAULT 0 COMMENT '有效期（交易日），0=训练结束前有效',
  remaining_days INT NOT NULL DEFAULT 0 COMMENT '剩余有效期',
  status VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT 'pending/working/filled/completed/expired/rejected/cancelled/terminated',
  status_reason VARCHAR(255) NULL COMMENT '状态原因',
  fills INT NOT NULL DEFAULT 0 COMMENT '累计成交次数',
  last_fill_date DATE NULL COMMENT '最后一次成交交易日',
  armed TINYINT(1) NOT NULL DEFAULT 1 COMMENT '重复单是否已重新武装',
  anchor_price DECIMAL(12,3) NULL COMMENT '网格锚点价',
  tp_price DECIMAL(12,3) NULL COMMENT '止盈价',
  sl_price DECIMAL(12,3) NULL COMMENT '止损价',
  target_price DECIMAL(12,3) NULL COMMENT '目标触发价',
  created_date DATE NOT NULL COMMENT '创建日（当日不检测）',
  created_seq INT NOT NULL DEFAULT 0 COMMENT '创建顺序，同日按此逐笔检测',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_to_uuid (uuid),
  KEY idx_to_session_status (session_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股感训练条件单（模式化）';

CREATE TABLE IF NOT EXISTS training_fill (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  session_id BIGINT NOT NULL COMMENT '所属训练会话',
  order_id BIGINT NOT NULL COMMENT '所属条件单',
  trade_date DATE NOT NULL COMMENT '成交交易日',
  leg_no INT NOT NULL DEFAULT 1 COMMENT '同单内第几笔成交（网格格号）',
  side VARCHAR(8) NOT NULL COMMENT 'buy/sell',
  price DECIMAL(12,3) NOT NULL COMMENT '成交价',
  qty INT NOT NULL COMMENT '成交股数',
  fee DECIMAL(12,2) NOT NULL DEFAULT 0.00 COMMENT '费用合计',
  status_reason VARCHAR(255) NULL COMMENT '成交说明（触发方式等）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_tf_uuid (uuid),
  KEY idx_tf_session_date (session_id, trade_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股感训练条件单成交明细（支撑网格多格）';

CREATE TABLE IF NOT EXISTS training_trade (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  session_id BIGINT NOT NULL COMMENT '所属训练会话',
  trade_date DATE NOT NULL COMMENT '成交交易日',
  side VARCHAR(8) NOT NULL COMMENT 'buy/sell',
  price DECIMAL(12,3) NOT NULL COMMENT '成交价',
  qty INT NOT NULL COMMENT '成交股数',
  fee DECIMAL(12,2) NOT NULL DEFAULT 0.00 COMMENT '费用合计',
  realized_pnl DECIMAL(14,2) NOT NULL DEFAULT 0.00 COMMENT '卖出按加权成本结转的已实现盈亏',
  source VARCHAR(32) NOT NULL COMMENT '成交来源：手动/网格买入/止盈止损-止损…',
  order_id BIGINT NULL COMMENT '关联条件单 id（手动为 NULL）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_tt_uuid (uuid),
  KEY idx_tt_session_date (session_id, trade_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股感训练成交记录（手动 + 条件单）';

CREATE TABLE IF NOT EXISTS training_snapshot (
  id BIGINT NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL COMMENT '对外唯一标识',
  session_id BIGINT NOT NULL COMMENT '所属训练会话',
  trade_date DATE NOT NULL COMMENT '快照交易日（收盘后）',
  cash DECIMAL(14,2) NOT NULL COMMENT '收盘后现金',
  position INT NOT NULL DEFAULT 0 COMMENT '收盘后持仓',
  available_position INT NOT NULL DEFAULT 0 COMMENT '收盘后可卖',
  reserved_position INT NOT NULL DEFAULT 0 COMMENT '收盘后条件单占用',
  market_value DECIMAL(14,2) NOT NULL DEFAULT 0.00 COMMENT '持仓市值',
  equity DECIMAL(14,2) NOT NULL COMMENT '总资产',
  drawdown DECIMAL(6,2) NOT NULL DEFAULT 0.00 COMMENT '相对历史峰值的回撤（%）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_tsnap_uuid (uuid),
  UNIQUE KEY uk_tsnap_session_date (session_id, trade_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='股感训练每日账户快照';
