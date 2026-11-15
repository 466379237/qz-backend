-- 关注列表增加业务标识字段：用于复盘检测到跌破止损价后自动转入关注并打标
ALTER TABLE watchlist
  ADD COLUMN watch_tag VARCHAR(32) NULL COMMENT '关注标识：STOP_LOSS_BREAK=止损破位' AFTER watch_level;
