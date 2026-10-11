-- ============================================================
-- 迁移脚本 151: 周复盘（weekly_reviews + weekly_review_stocks）
-- 功能：
--   复盘管理拆分为「日复盘 + 周复盘」后，为周复盘提供落库支持：
--   1. weekly_reviews        —— 每用户每周一条主记录（周区间 + 投资方向 + 备注）
--   2. weekly_review_stocks  —— 周复盘个股决策（继续持有/减仓/卖出 + 理由 + 周行情快照）
-- 幂等性：
--   - 两表均使用 CREATE TABLE IF NOT EXISTS，重复执行安全
-- ============================================================

-- 1. 周复盘主表
CREATE TABLE IF NOT EXISTS weekly_reviews (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL COMMENT '唯一标识',
  user_id BIGINT NOT NULL COMMENT '所属用户ID',
  week_start_date DATE NOT NULL COMMENT '周起始日(周一) YYYY-MM-DD',
  week_end_date DATE NOT NULL COMMENT '周结束日(周日) YYYY-MM-DD',
  investment_direction TEXT NULL COMMENT '下周投资方向',
  notes TEXT NULL COMMENT '总体备注',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  deleted_by VARCHAR(50) NULL,
  UNIQUE KEY uk_user_week (user_id, week_start_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='周复盘记录';

-- 2. 周复盘个股决策表
CREATE TABLE IF NOT EXISTS weekly_review_stocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  weekly_review_id BIGINT NOT NULL COMMENT '关联 weekly_reviews.id',
  stock_code VARCHAR(10) NOT NULL COMMENT '证券代码',
  stock_name VARCHAR(32) NOT NULL COMMENT '证券名称',
  decision VARCHAR(16) NOT NULL COMMENT 'HOLD继续持有 / REDUCE减仓 / SELL卖出',
  reason TEXT NULL COMMENT '决策理由',
  week_start_price DECIMAL(10,3) NULL COMMENT '周初价(周内首条快照)',
  week_end_price DECIMAL(10,3) NULL COMMENT '周末价(周内末条快照)',
  week_change_pct DECIMAL(8,2) NULL COMMENT '周涨跌幅%',
  week_pnl DECIMAL(14,2) NULL COMMENT '周末浮盈(末日快照 unrealized_pnl)',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  KEY idx_weekly_review_id (weekly_review_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='周复盘个股决策';