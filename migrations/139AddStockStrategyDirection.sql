-- ============================================================
-- 迁移脚本 139: 新增战法方向明细表 stock_strategy_direction
-- 用途：存储每股×每战法最新一条「看涨/看跌/中性」方向，
--       由测评(ai-query)与复盘路径在权威信号回写后幂等 upsert，
--       供个股详情方向展示与首页「看涨/看跌」两个模块查询复用
-- ============================================================

CREATE TABLE IF NOT EXISTS `stock_strategy_direction` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `uuid` VARCHAR(36) NOT NULL,
  `user_id` BIGINT NOT NULL COMMENT '所属用户ID',
  `stock_code` VARCHAR(20) NOT NULL COMMENT '证券代码',
  `stock_name` VARCHAR(64) DEFAULT NULL COMMENT '证券名称',
  `strategy_key` VARCHAR(32) NOT NULL COMMENT '战法键（strategies.strategy_key）',
  `strategy_name` VARCHAR(64) DEFAULT NULL COMMENT '战法名称（strategies.strategy_name）',
  `signal` TEXT COMMENT '统一信号（权威快照）',
  `direction` VARCHAR(16) DEFAULT NULL COMMENT '方向：看涨/看跌/中性',
  `trade_date` DATE DEFAULT NULL COMMENT '数据交易日',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_stock_strategy` (`user_id`, `stock_code`, `strategy_key`),
  KEY `idx_user_stock` (`user_id`, `stock_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='战法方向明细表（每股×每战法最新一条）';