-- 迁移：review_holdings 表增加个人复盘状态字段
-- 状态：NULL-未编辑, DRAFT-草稿, COMPLETED-已完成
-- 执行：docker exec -i stock-sms-mysql mysql -uroot -p123456 stock_sms < 033AddReviewHoldingStatus.sql

ALTER TABLE review_holdings
  ADD COLUMN personal_review_status VARCHAR(16) DEFAULT NULL COMMENT '个人复盘状态：NULL-未编辑, DRAFT-草稿, COMPLETED-已完成',
  ADD INDEX idx_personal_review_status (personal_review_status);
