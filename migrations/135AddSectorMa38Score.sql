-- ============================================================
-- 迁移脚本 135: 板块38战法评分表 sector_ma38_score
-- 涉及表： sector_ma38_score
-- 用途：个人复盘时对概念板块按38战法(3日/8日均线)批量评分落库，
--       复盘完成后按 user+concept+trade_date 幂等 upsert，供板块列表综合排序
-- ============================================================

-- 幂等：存在则跳过
CREATE TABLE IF NOT EXISTS `sector_ma38_score` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `uuid` VARCHAR(36) NOT NULL UNIQUE,
  `user_id` INT NOT NULL COMMENT '所属用户ID',
  `concept_id` BIGINT NOT NULL COMMENT '概念板块ID',
  `concept_name` VARCHAR(64) NOT NULL COMMENT '板块名称（冗余快照）',
  `concept_code` VARCHAR(16) DEFAULT NULL COMMENT '东财板块BK码（可空）',
  `trade_date` DATE NOT NULL COMMENT '评分对应交易日',
  `total_score` DECIMAL(8,4) NOT NULL COMMENT '总分=各评分项之和',
  `golden_cross` DECIMAL(8,4) DEFAULT NULL COMMENT '金叉/死叉评分',
  `trend` DECIMAL(8,4) DEFAULT NULL COMMENT '趋势（多头/空头）评分',
  `trend_scope` DECIMAL(8,4) DEFAULT NULL COMMENT '趋势扩大/缩小评分',
  `new_high_low` DECIMAL(8,4) DEFAULT NULL COMMENT '创新高/新低评分',
  `high_low` DECIMAL(8,4) DEFAULT NULL COMMENT '高点/低点评分',
  `close_price` DECIMAL(14,4) DEFAULT NULL COMMENT '最新收盘价（原始指标）',
  `ma3` DECIMAL(14,4) DEFAULT NULL COMMENT '当日MA3',
  `ma8` DECIMAL(14,4) DEFAULT NULL COMMENT '当日MA8',
  `diff_pct` DECIMAL(10,4) DEFAULT NULL COMMENT '(ma3-ma8)/ma8*100，强度排序',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_user_concept_date` (`user_id`, `concept_id`, `trade_date`),
  KEY `idx_user_date` (`user_id`, `trade_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='板块38战法评分';