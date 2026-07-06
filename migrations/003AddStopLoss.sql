-- ============================================================
-- 迁移脚本 003: 新增盈利止损模块相关表
-- 功能：新增交易轮次表、止损配置表，修改交易记录表
-- ============================================================

-- 1. 新增交易轮次表 trading_rounds
-- 用于记录每只股票的交易轮次，持仓清零时结束当前轮次，再次买入时开启新轮次
CREATE TABLE IF NOT EXISTS trading_rounds (
  id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '轮次ID',
  stock_code VARCHAR(10) NOT NULL COMMENT '股票代码',
  stock_name VARCHAR(32) NOT NULL COMMENT '股票名称',
  round_number INT NOT NULL COMMENT '轮次序号（同一股票递增）',
  status ENUM('ACTIVE', 'CLOSED') DEFAULT 'ACTIVE' COMMENT '轮次状态：ACTIVE-进行中，CLOSED-已结束',
  open_date DATETIME NOT NULL COMMENT '开仓时间（首次买入时间）',
  close_date DATETIME COMMENT '平仓时间（持仓清零时间）',
  total_profit DECIMAL(12,2) COMMENT '本轮次总盈亏',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME,
  INDEX idx_stock_code (stock_code),
  INDEX idx_status (status)
) COMMENT='交易轮次表 - 记录每只股票的交易轮次';

-- 2. 新增止损配置表 stop_loss_configs
-- 用于存储每只持仓股票的止损线配置（固定价格/比例/追踪止损）
CREATE TABLE IF NOT EXISTS stop_loss_configs (
  id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '配置ID',
  stock_code VARCHAR(10) NOT NULL COMMENT '股票代码',
  stop_loss_price DECIMAL(10,3) COMMENT '固定止损价格',
  stop_loss_ratio DECIMAL(5,2) COMMENT '止损比例（百分比，如-5表示-5%）',
  trailing_stop_ratio DECIMAL(5,2) COMMENT '追踪止损比例（从最高点回落百分比）',
  is_active TINYINT(1) DEFAULT 1 COMMENT '是否启用',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME,
  UNIQUE KEY uk_stock_code (stock_code)
) COMMENT='止损配置表 - 存储每只股票的止损线配置';

-- 3. 修改交易记录表 trades，新增交易理由和轮次关联字段
ALTER TABLE trades
  ADD COLUMN reason TEXT COMMENT '交易理由（买入时必填，卖出时选填）',
  ADD COLUMN round_id BIGINT COMMENT '关联的交易轮次ID',
  ADD INDEX idx_round_id (round_id);

-- 4. 为现有交易记录创建默认轮次（数据迁移）
-- 按股票分组，为每只已有交易的股票创建第1轮次
INSERT INTO trading_rounds (stock_code, stock_name, round_number, status, open_date)
SELECT 
  t.stock_code,
  t.stock_name,
  1 AS round_number,
  CASE 
    WHEN (SUM(CASE WHEN t.trade_type = 'BUY' THEN t.quantity ELSE 0 END) - 
          SUM(CASE WHEN t.trade_type = 'SELL' THEN t.quantity ELSE 0 END)) > 0 
    THEN 'ACTIVE' 
    ELSE 'CLOSED' 
  END AS status,
  MIN(t.trade_time) AS open_date
FROM trades t
WHERE t.deleted_at IS NULL
GROUP BY t.stock_code, t.stock_name;

-- 5. 将现有交易记录关联到对应的轮次
UPDATE trades t
SET t.round_id = (
  SELECT tr.id FROM trading_rounds tr 
  WHERE tr.stock_code = t.stock_code 
  AND tr.round_number = 1
  AND tr.deleted_at IS NULL
)
WHERE t.deleted_at IS NULL AND t.round_id IS NULL;
