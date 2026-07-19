-- 复盘管理模块表
-- 复盘记录表：存储每次股票复盘的记录
-- 复盘持股明细表：存储每一次复盘中逐只股票的复盘详情

CREATE TABLE IF NOT EXISTS review_records (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  review_time DATETIME NOT NULL COMMENT '复盘时间',
  title VARCHAR(128) NOT NULL COMMENT '复盘标题',
  content TEXT DEFAULT NULL COMMENT '复盘内容/总结',
  holding_data JSON DEFAULT NULL COMMENT '上传的持股原始数据（JSON格式）',
  ai_review_result JSON DEFAULT NULL COMMENT 'AI逐行复盘结果（JSON格式）',
  status ENUM('PENDING', 'COMPLETED', 'FAILED') DEFAULT 'PENDING' NOT NULL COMMENT '复盘状态：PENDING-处理中, COMPLETED-已完成, FAILED-失败',
  note TEXT DEFAULT NULL COMMENT '备注',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME DEFAULT NULL,
  deleted_by VARCHAR(50) DEFAULT NULL,
  INDEX idx_review_time (review_time),
  INDEX idx_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='复盘记录表';

CREATE TABLE IF NOT EXISTS review_holdings (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  review_id BIGINT NOT NULL COMMENT '关联复盘记录ID',
  stock_code VARCHAR(10) NOT NULL COMMENT '股票代码',
  stock_name VARCHAR(32) NOT NULL COMMENT '股票名称',
  quantity INT DEFAULT NULL COMMENT '持仓数量',
  cost_price DECIMAL(10,3) DEFAULT NULL COMMENT '成本价',
  latest_price DECIMAL(10,3) DEFAULT NULL COMMENT '现价',
  market_value DECIMAL(14,2) DEFAULT NULL COMMENT '市值',
  unrealized_pnl DECIMAL(14,2) DEFAULT NULL COMMENT '盈亏',
  pnl_ratio DECIMAL(8,2) DEFAULT NULL COMMENT '盈亏率',
  ai_analysis TEXT DEFAULT NULL COMMENT 'AI复盘分析',
  ai_suggestion TEXT DEFAULT NULL COMMENT 'AI建议',
  personal_note TEXT DEFAULT NULL COMMENT '个人复盘笔记',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_review_id (review_id),
  INDEX idx_stock_code (stock_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='复盘持股明细表';
