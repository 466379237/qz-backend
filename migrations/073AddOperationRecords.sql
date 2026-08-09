-- 操作记录表：券商成交明细导入存档（复盘流水，不驱动股池/开关轮）
-- 2026-08-06

CREATE TABLE IF NOT EXISTS `operation_records` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `uuid` VARCHAR(36) NOT NULL COMMENT '业务UUID',
  `user_id` BIGINT NOT NULL COMMENT '所属用户ID',
  `import_batch_id` VARCHAR(20) NOT NULL COMMENT '导入批次ID(yyyyMMddHHmmss)',
  `trade_date` DATE NOT NULL COMMENT '成交日期',
  `trade_time` VARCHAR(8) NOT NULL COMMENT '成交时间HH:mm:ss',
  `stock_code` VARCHAR(10) NOT NULL COMMENT '证券代码',
  `stock_name` VARCHAR(32) NOT NULL COMMENT '证券名称',
  `direction` VARCHAR(16) NOT NULL COMMENT '委托方向：证券买入/证券卖出',
  `quantity` INT NOT NULL COMMENT '成交数量',
  `avg_price` DECIMAL(10,3) NOT NULL COMMENT '成交均价',
  `amount` DECIMAL(14,2) NOT NULL COMMENT '成交金额',
  `commission` DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT '佣金',
  `other_fee` DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT '其他费用',
  `stamp_tax` DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT '印花税',
  `transfer_fee` DECIMAL(12,2) NOT NULL DEFAULT 0 COMMENT '过户费',
  `cash_balance` DECIMAL(14,2) DEFAULT NULL COMMENT '资金余额',
  `share_balance` INT DEFAULT NULL COMMENT '股份余额',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `deleted_at` DATETIME DEFAULT NULL COMMENT '逻辑删除时间',
  `deleted_by` VARCHAR(50) DEFAULT NULL COMMENT '删除操作者',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_operation_records_uuid` (`uuid`),
  KEY `idx_op_user_trade_date` (`user_id`, `trade_date`),
  KEY `idx_op_user_batch` (`user_id`, `import_batch_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='操作记录（券商成交明细存档）';
