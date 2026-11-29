-- ============================================================
-- 235 股感训练分时回放：分钟K缓存表 + 开关
--
-- 背景：训练原本只有日K（一天一跳）。分时回放需要单日 5 分钟档（48 档/日）。
-- 免费源窗口有限（新浪约 42 个交易日 / 东财约 31 个交易日），训练区间可回溯 500 日，
-- 因此：窗口内落库真实分钟数据，超窗由日K插值 synthetic（前端标注"示意"）。
-- 唯一键保证重复抓取幂等；synthetic=1 标识示意数据，真实数据回写时覆盖。
-- ============================================================

CREATE TABLE IF NOT EXISTS stock_minute_bars (
  id BIGINT NOT NULL AUTO_INCREMENT,
  stock_code VARCHAR(10) NOT NULL COMMENT '6位证券代码',
  granularity VARCHAR(8) NOT NULL DEFAULT '5m' COMMENT '粒度：5m（当前）/ 1m（预留）',
  trade_date DATE NOT NULL COMMENT '交易日',
  minute_time VARCHAR(5) NOT NULL COMMENT '区间结束时刻 HH:mm（09:35 覆盖 09:30-09:35）',
  open DECIMAL(12,3) NOT NULL,
  high DECIMAL(12,3) NOT NULL,
  low DECIMAL(12,3) NOT NULL,
  close DECIMAL(12,3) NOT NULL,
  volume BIGINT NOT NULL DEFAULT 0 COMMENT '成交量（手）',
  amount DECIMAL(20,2) NULL COMMENT '成交额（元）',
  source VARCHAR(32) NOT NULL DEFAULT '' COMMENT 'sina-5m / eastmoney-5m / synthetic',
  synthetic INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '1=日K插值示意，0=真实分钟数据',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_smb_code_gran_date_time (stock_code, granularity, trade_date, minute_time),
  KEY idx_smb_date (trade_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='分钟K线缓存（股感训练分时回放）';

-- ------------------------------------------------------------
-- 开关：默认关闭，B4 灰度时再打开；关闭时分钟接口直接拒绝，前端回退日K播放
-- ------------------------------------------------------------
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'training_minute_playback_enabled', 'false', '训练分时回放', 'training',
       '股感训练是否启用分时播放（关闭时前端按原日K一天一跳播放）', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'training_minute_playback_enabled' AND deleted_at IS NULL
);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'training_minute_granularity', '5m', '训练分时粒度', 'training',
       '分时数据粒度（当前仅 5m）', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'training_minute_granularity' AND deleted_at IS NULL
);

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'training_minute_synthetic_fallback', 'true', '训练分时超窗示意', 'training',
       '训练日期超出免费源窗口时，是否用日K插值生成示意曲线（关闭则该日不支持分时）', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'training_minute_synthetic_fallback' AND deleted_at IS NULL
);
