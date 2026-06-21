-- ============================================================
-- v1.1 增量DDL：用户表 + 周计划表 + 关注列表表
-- 执行顺序：在001Init.sql之后执行
-- ============================================================

-- 1. 用户表
CREATE TABLE IF NOT EXISTS `users` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `username` VARCHAR(64) NOT NULL COMMENT '登录用户名',
  `password_hash` VARCHAR(256) NOT NULL COMMENT '密码哈希(bcrypt)',
  `display_name` VARCHAR(64) NOT NULL COMMENT '显示名称',
  `role` ENUM('ADMIN', 'USER') NOT NULL DEFAULT 'USER' COMMENT '角色',
  `last_login_at` DATETIME DEFAULT NULL COMMENT '最后登录时间',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户表';

-- 2. 周计划表
CREATE TABLE IF NOT EXISTS `weekly_plans` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `user_id` BIGINT NOT NULL COMMENT '关联用户ID',
  `stock_code` VARCHAR(10) NOT NULL COMMENT '股票代码',
  `stock_name` VARCHAR(32) NOT NULL COMMENT '股票名称',
  `action` ENUM('BUY', 'SELL', 'WATCH') NOT NULL COMMENT '操作类型',
  `target_price` DECIMAL(10,3) DEFAULT NULL COMMENT '目标价格',
  `week_year` INT NOT NULL COMMENT '年份',
  `week_number` INT NOT NULL COMMENT '第几周(ISO 8601)',
  `week_start_date` DATE NOT NULL COMMENT '周开始日期(周一)',
  `week_end_date` DATE NOT NULL COMMENT '周结束日期(周日)',
  `note` TEXT COMMENT '备注',
  `status` ENUM('PENDING', 'EXECUTED', 'CANCELLED', 'SKIPPED', 'REVIEWED') NOT NULL DEFAULT 'PENDING' COMMENT '状态',
  `source` VARCHAR(32) DEFAULT 'MANUAL' COMMENT '计划来源: MANUAL/IMA_WATCHLIST/EASTMONEY/HOLDING/SIGNAL',
  `executed_trade_id` BIGINT DEFAULT NULL COMMENT '执行关联交易ID',
  `executed_at` DATETIME DEFAULT NULL COMMENT '执行时间',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  `deleted_at` DATETIME DEFAULT NULL COMMENT '逻辑删除时间',
  `deleted_by` VARCHAR(50) DEFAULT NULL COMMENT '删除操作者',
  PRIMARY KEY (`id`),
  KEY `idx_user_week` (`user_id`, `week_year`, `week_number`),
  KEY `idx_status` (`status`),
  KEY `idx_stock_code` (`stock_code`),
  CONSTRAINT `fk_wp_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='周计划表';

-- 3. 关注列表表
CREATE TABLE IF NOT EXISTS `watchlist` (
  `id` BIGINT NOT NULL AUTO_INCREMENT COMMENT '主键',
  `user_id` BIGINT NOT NULL COMMENT '关联用户ID',
  `stock_code` VARCHAR(10) NOT NULL COMMENT '股票代码',
  `stock_name` VARCHAR(32) NOT NULL COMMENT '股票名称',
  `source` ENUM('SIGNAL', 'MANUAL') NOT NULL DEFAULT 'MANUAL' COMMENT '来源',
  `source_channel` VARCHAR(64) DEFAULT NULL COMMENT '来源频道名',
  `source_signal_id` BIGINT DEFAULT NULL COMMENT '关联信号ID',
  `note` TEXT COMMENT '关注备注',
  `status` ENUM('WATCHING', 'HOLDING', 'PAST_HOLDING') NOT NULL DEFAULT 'WATCHING' COMMENT '状态',
  `promoted_trade_id` BIGINT DEFAULT NULL COMMENT '转持有关联交易ID',
  `promoted_at` DATETIME DEFAULT NULL COMMENT '转持有时间',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  `deleted_at` DATETIME DEFAULT NULL COMMENT '逻辑删除时间',
  `deleted_by` VARCHAR(50) DEFAULT NULL COMMENT '删除操作者',
  PRIMARY KEY (`id`),
  KEY `idx_user_status` (`user_id`, `status`),
  KEY `idx_stock_code` (`stock_code`),
  KEY `idx_source_channel` (`source_channel`),
  CONSTRAINT `fk_wl_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='关注列表表';

-- 4. 初始化默认管理员用户（密码: admin123）
INSERT INTO `users` (`username`, `password_hash`, `display_name`, `role`)
VALUES ('admin', '$2b$10$N9qo8uLOickgx2ZMRZoMy.MrqK3VgJU8vNVlZbIuLxQbK1RYrGQK.', '管理员', 'ADMIN');
