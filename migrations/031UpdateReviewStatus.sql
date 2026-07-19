-- 迁移：更新复盘状态枚举，新增PERSONAL_REVIEWED状态
-- 执行：docker exec -i stock-sms-mysql mysql -uroot -p123456 stock_sms < 031UpdateReviewStatus.sql

ALTER TABLE review_records MODIFY COLUMN status ENUM('PENDING', 'PERSONAL_REVIEWED', 'COMPLETED', 'FAILED') NOT NULL DEFAULT 'PENDING';
