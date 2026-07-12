-- 股池轮次记录表
-- 每条记录是一条独立的轮次原因/备注条目
-- 同一个股票同一个轮次号可以有多条记录
CREATE TABLE IF NOT EXISTS stock_round_records (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  stock_code VARCHAR(10) NOT NULL COMMENT '股票代码',
  stock_name VARCHAR(32) NOT NULL COMMENT '股票名称',
  round_number INT NOT NULL COMMENT '轮次号（对应 stock_pool.version）',
  reason TEXT DEFAULT NULL COMMENT '发起原因',
  note TEXT DEFAULT NULL COMMENT '备注信息',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='股池轮次记录表';
