-- 复盘记录表 review_records 增加 batch_id 字段，用于关联快照批次
ALTER TABLE review_records
ADD COLUMN batch_id VARCHAR(20) DEFAULT NULL COMMENT '关联的快照批次ID' AFTER `id`;
