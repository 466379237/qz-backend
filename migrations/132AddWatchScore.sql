-- 关注股评分分级：累计积分 watch_score（默认0）+ 派生级别 watch_level
-- watch_score 随每日复盘「关注股购入检查」人工决策增减（建议购入+1 / 观望0 / 不购入-1）
-- watch_level 由 watch_score 派生：>=2 ACTIVE积极关注 / 0~1 NORMAL普通关注 / <=-1 CAUTION谨慎观察 / <=-5 触发自动退出（软删除，不落级别）
ALTER TABLE watchlist
  ADD COLUMN watch_score INT NOT NULL DEFAULT 0,
  ADD COLUMN watch_level VARCHAR(16) NOT NULL DEFAULT 'NORMAL';