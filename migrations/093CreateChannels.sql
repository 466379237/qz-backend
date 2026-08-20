-- ============================================================
-- 093 Channels: channels + channel_stocks
-- 渠道商管理：渠道商主表 + 推荐股票清单（含建议买入/止损/仓位）
-- 去重靠应用层（查询过滤 deleted_at IS NULL），与 watchlist 软删模式一致
-- ============================================================

CREATE TABLE IF NOT EXISTS channels (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL COMMENT 'user id',
  name VARCHAR(64) NOT NULL COMMENT 'channel name',
  enabled BOOLEAN NOT NULL DEFAULT TRUE COMMENT 'enabled',
  remark TEXT NULL COMMENT 'remark',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by VARCHAR(50) NULL,
  UNIQUE KEY uk_channels_uuid (uuid),
  KEY idx_channels_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='channels';

CREATE TABLE IF NOT EXISTS channel_stocks (
  uuid VARCHAR(36) NOT NULL,
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  channel_id BIGINT NOT NULL COMMENT 'channel id',
  user_id BIGINT NOT NULL COMMENT 'user id',
  stock_code VARCHAR(10) NOT NULL COMMENT 'stock code',
  stock_name VARCHAR(32) NOT NULL COMMENT 'stock name',
  buy_range VARCHAR(64) NULL COMMENT 'suggested buy range',
  stop_loss_range VARCHAR(64) NULL COMMENT 'suggested stop loss range',
  position VARCHAR(32) NULL COMMENT 'suggested position',
  note TEXT NULL COMMENT 'note',
  synced_at DATETIME NULL COMMENT 'promoted to watchlist time; null=not promoted',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by VARCHAR(50) NULL,
  UNIQUE KEY uk_channel_stocks_uuid (uuid),
  KEY idx_channel_stocks_channel (channel_id),
  KEY idx_channel_stocks_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='channel stocks';
