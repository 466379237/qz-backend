-- 筹码分布快照表（按 股票+交易日 幂等去重）
-- 数据为公开行情衍生（日K+流通股本+股东户数），无需 user_id 隔离，全局共享
-- 股东户数为东财最新披露期值（holder_data_date 与 snapshot_date 分离，可能不同日）
CREATE TABLE IF NOT EXISTS `chip_snapshots` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `uuid` VARCHAR(36) NOT NULL UNIQUE,
  `stock_code` VARCHAR(6) NOT NULL COMMENT '股票代码',
  `stock_name` VARCHAR(64) COMMENT '股票名称（冗余方便查看）',
  `snapshot_date` DATE NOT NULL COMMENT '交易日（筹码现价对应K线收盘日）',
  `window_days` INT NOT NULL DEFAULT 250 COMMENT '估算窗口（交易日数）',
  `float_shares` BIGINT COMMENT '流通股本（股）',
  `current_price` DECIMAL(10,3) COMMENT '现价（前复权）',
  `avg_cost` DECIMAL(10,3) COMMENT '加权平均成本（元）',
  `peak_price` DECIMAL(10,3) COMMENT '主峰价位（元）',
  `profit_ratio` DECIMAL(6,2) COMMENT '获利比例 %',
  `concentration90` DECIMAL(6,2) COMMENT '90%筹码集中度 %',
  `cost_low90` DECIMAL(10,3) COMMENT '90%筹码成本下沿',
  `cost_high90` DECIMAL(10,3) COMMENT '90%筹码成本上沿',
  `stage` VARCHAR(20) COMMENT '阶段键 BUILD/PUMP/WASH/BREAK/EXIT/WATCH',
  `stage_label` VARCHAR(32) COMMENT '阶段中文标签',
  `stage_reasons` JSON COMMENT '阶段命中依据（≤3条）',
  `stage_metrics` JSON COMMENT '阶段判读核心指标快照',
  `distribution` JSON NOT NULL COMMENT '完整筹码分布（含bins）',
  `holder_num` BIGINT COMMENT '股东户数（东财最新披露期）',
  `holder_num_change` BIGINT COMMENT '股东户数较上期增减',
  `holder_num_ratio` DECIMAL(8,2) COMMENT '股东户数环比 %（负=筹码集中）',
  `holder_data_date` DATE COMMENT '股东户数统计截止日',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_stock_date` (`stock_code`, `snapshot_date`),
  KEY `idx_snapshot_date` (`snapshot_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='筹码分布每日快照（含股东户数）';