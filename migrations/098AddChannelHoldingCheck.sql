-- ============================================================
-- 098 渠道商持仓检查：review_records 增加 channel_holding_check
-- 个人复盘流程中，关注股购入检查完成后对渠道商股票进行 AI 分析与人工确认
-- 存储 JSON：{ status, updatedAt, items: [{ channelId, channelName, stockId, ... }] }
-- ============================================================

ALTER TABLE review_records
  ADD COLUMN channel_holding_check JSON NULL COMMENT 'channel holding check (AI + manual)';