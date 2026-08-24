-- 38战法 MA3/MA8 相差值历史表（按 用户+股票+交易日 幂等去重）
CREATE TABLE IF NOT EXISTS `stock_ma_diff_history` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `uuid` VARCHAR(36) NOT NULL UNIQUE,
  `user_id` INT NOT NULL,
  `stock_code` VARCHAR(20) NOT NULL,
  `stock_name` VARCHAR(64),
  `trade_date` DATE NOT NULL,
  `ma3` DECIMAL(10,3),
  `ma8` DECIMAL(10,3),
  `diff_pct` DECIMAL(10,4),
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_user_stock_date` (`user_id`, `stock_code`, `trade_date`),
  KEY `idx_user_stock_date` (`user_id`, `stock_code`, `trade_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
