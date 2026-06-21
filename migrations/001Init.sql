-- ============================================================
-- 股票短信智能分析系统 - 数据库初始化 DDL (v1.0)
-- 包含 5 张基础表
-- ============================================================

-- 1. 短信原始记录表
CREATE TABLE IF NOT EXISTS `sms_records` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `device_id` VARCHAR(64) NOT NULL COMMENT '上报设备标识',
  `sender_phone` VARCHAR(20) NOT NULL COMMENT '短信发送方号码',
  `sms_content` TEXT NOT NULL COMMENT '短信原始正文',
  `sms_time` DATETIME NOT NULL COMMENT '短信接收时间',
  `sms_type` ENUM('TRADE_CONFIRM', 'MEMBER_SIGNAL', 'UNKNOWN') NOT NULL DEFAULT 'UNKNOWN' COMMENT '短信类型',
  `content_hash` VARCHAR(64) NOT NULL COMMENT '短信内容hash(幂等去重)',
  `upload_status` ENUM('PENDING', 'UPLOADED', 'FAILED') NOT NULL DEFAULT 'PENDING' COMMENT '上报状态',
  `parse_status` ENUM('PENDING', 'PARSED', 'FAILED', 'MANUAL') NOT NULL DEFAULT 'PENDING' COMMENT '解析状态',
  `uploaded_at` DATETIME DEFAULT NULL COMMENT '上报时间',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `deleted_at` DATETIME DEFAULT NULL COMMENT '逻辑删除时间',
  `deleted_by` VARCHAR(50) DEFAULT NULL COMMENT '删除操作者',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_content_hash` (`content_hash`),
  KEY `idx_sms_time` (`sms_time`),
  KEY `idx_sms_type` (`sms_type`),
  KEY `idx_parse_status` (`parse_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='短信原始记录表';

-- 2. 交易记录表
CREATE TABLE IF NOT EXISTS `trades` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `sms_record_id` BIGINT DEFAULT NULL COMMENT '关联短信原始记录ID',
  `stock_code` VARCHAR(10) NOT NULL COMMENT '股票代码',
  `stock_name` VARCHAR(32) NOT NULL COMMENT '股票名称',
  `trade_type` ENUM('BUY', 'SELL') NOT NULL COMMENT '交易方向',
  `quantity` INT NOT NULL COMMENT '成交数量(股)',
  `price` DECIMAL(10,3) NOT NULL COMMENT '成交价格(元)',
  `amount` DECIMAL(12,2) NOT NULL COMMENT '成交金额(元)',
  `trade_time` DATETIME NOT NULL COMMENT '成交时间',
  `source` VARCHAR(16) NOT NULL DEFAULT 'eastmoney' COMMENT '来源标识',
  `related_signal_id` BIGINT DEFAULT NULL COMMENT '关联会员信号ID',
  `parse_confidence` DECIMAL(3,2) DEFAULT NULL COMMENT 'AI解析置信度',
  `parse_status` ENUM('SUCCESS', 'FAILED', 'MANUAL') NOT NULL DEFAULT 'SUCCESS' COMMENT '解析状态',
  `manual_corrected` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否人工修正',
  `note` TEXT COMMENT '备注',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  `deleted_at` DATETIME DEFAULT NULL COMMENT '逻辑删除时间',
  `deleted_by` VARCHAR(50) DEFAULT NULL COMMENT '删除操作者',
  PRIMARY KEY (`id`),
  KEY `idx_stock_code` (`stock_code`),
  KEY `idx_trade_time` (`trade_time`),
  KEY `idx_trade_type` (`trade_type`),
  KEY `idx_sms_record` (`sms_record_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='交易记录表';

-- 3. 会员信号表
CREATE TABLE IF NOT EXISTS `signals` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `sms_record_id` BIGINT NOT NULL COMMENT '关联短信原始记录ID',
  `source_name` VARCHAR(64) NOT NULL COMMENT '信号来源名称',
  `source_phone` VARCHAR(20) NOT NULL COMMENT '信号来源号码',
  `stock_code` VARCHAR(10) NOT NULL COMMENT '股票代码',
  `stock_name` VARCHAR(32) NOT NULL COMMENT '股票名称',
  `signal_type` ENUM('BUY', 'SELL', 'STOP_LOSS', 'TAKE_PROFIT', 'WATCH') NOT NULL COMMENT '信号类型',
  `suggested_price` DECIMAL(10,3) DEFAULT NULL COMMENT '建议操作价格',
  `signal_time` DATETIME NOT NULL COMMENT '信号发出时间',
  `followed` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否已跟随',
  `related_trade_id` BIGINT DEFAULT NULL COMMENT '关联交易记录ID',
  `parse_confidence` DECIMAL(3,2) NOT NULL COMMENT 'AI解析置信度',
  `parse_status` ENUM('SUCCESS', 'FAILED', 'MANUAL') NOT NULL DEFAULT 'SUCCESS' COMMENT '解析状态',
  `manual_corrected` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否人工修正',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  `deleted_at` DATETIME DEFAULT NULL COMMENT '逻辑删除时间',
  `deleted_by` VARCHAR(50) DEFAULT NULL COMMENT '删除操作者',
  PRIMARY KEY (`id`),
  KEY `idx_source_name` (`source_name`),
  KEY `idx_stock_code` (`stock_code`),
  KEY `idx_signal_time` (`signal_time`),
  KEY `idx_sms_record` (`sms_record_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='会员信号表';

-- 4. 信号来源配置表
CREATE TABLE IF NOT EXISTS `signal_sources` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `source_name` VARCHAR(64) NOT NULL COMMENT '来源名称',
  `source_phone` VARCHAR(20) NOT NULL COMMENT '来源号码',
  `keyword_pattern` VARCHAR(256) NOT NULL COMMENT '关键词匹配模板',
  `enabled` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否启用',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  `deleted_at` DATETIME DEFAULT NULL COMMENT '逻辑删除时间',
  `deleted_by` VARCHAR(50) DEFAULT NULL COMMENT '删除操作者',
  PRIMARY KEY (`id`),
  KEY `idx_source_phone` (`source_phone`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='信号来源配置表';

-- 5. 初始化默认信号来源
INSERT INTO `signal_sources` (`source_name`, `source_phone`, `keyword_pattern`, `enabled`) VALUES
('东方财富', '95079', '东方财富|委托|成交', 1);
