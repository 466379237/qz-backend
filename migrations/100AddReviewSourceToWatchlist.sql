-- ============================================================
-- 100 关注列表：source 增加 REVIEW 枚举值
-- 复盘创建时持仓清零（quantity=0）的股票自动转入关注列表，
-- 来源标记 REVIEW 与手动添加（MANUAL）/信号（SIGNAL）区分
-- ============================================================

ALTER TABLE watchlist
  MODIFY COLUMN source ENUM('SIGNAL', 'MANUAL', 'REVIEW') NOT NULL DEFAULT 'MANUAL'
  COMMENT '来源：SIGNAL-信号 MANUAL-手动 REVIEW-复盘清仓转入';
