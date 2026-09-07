-- ============================================================
-- 127 板块热度积分表（sector_heat_scores）+ 有效期配置播种
-- 用途：每交易日记录涨幅前10/跌幅前10板块当日涨跌幅（涨正跌负），
--       板块热度总分 = 有效期窗口内分值之和（可为负），过期不计入
-- 配置：sys_configs.sector_heat_valid_days（默认16天，常用设置「热点风向」分组可改）
-- 幂等：CREATE TABLE IF NOT EXISTS + INSERT ... WHERE NOT EXISTS
-- ============================================================

CREATE TABLE IF NOT EXISTS sector_heat_scores (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  uuid VARCHAR(36) NOT NULL UNIQUE,
  trade_date DATE NOT NULL COMMENT '交易日',
  sector_name VARCHAR(64) NOT NULL COMMENT '板块名称',
  sector_code VARCHAR(16) NULL COMMENT '东财板块BK码（如 BK1408），可空',
  change_pct DECIMAL(8,4) NOT NULL COMMENT '当日涨跌幅百分比=当日分值（涨正跌负）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_trade_date_sector_name (trade_date, sector_name),
  INDEX idx_sector_code (sector_code),
  INDEX idx_sector_name (sector_name)
) COMMENT '板块热度积分（每交易日每板块一条，同日重复刷新upsert覆盖）';

-- 播种有效期配置（默认16天）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'sector_heat_valid_days',
  '16',
  '板块热度有效期(天)',
  'hotspot',
  '板块热度积分的有效天数，超过则过期不计入总分；热度覆盖约50个主流板块（SECTOR_UNIVERSE），非全市场板块',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'sector_heat_valid_days' AND deleted_at IS NULL
);
