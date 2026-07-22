-- 复盘记录表新增：今天总体感受
ALTER TABLE review_records
  ADD COLUMN overall_feeling varchar(255) DEFAULT NULL COMMENT '今天总体感受';

-- 复盘记录表新增：今日持仓百分比
ALTER TABLE review_records
  ADD COLUMN position_percent decimal(5,2) DEFAULT NULL COMMENT '今日持仓(%)';