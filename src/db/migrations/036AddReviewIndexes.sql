-- 复盘模块索引补全：此前 review_records / review_holdings 除主键和 uuid 外无任何索引，
-- 列表（user_id + deleted_at + review_time 排序）、详情（review_id 关联）、历史复盘（stock_code）均走全表扫描
ALTER TABLE review_records
  ADD INDEX idx_review_records_user_time (user_id, deleted_at, review_time);

ALTER TABLE review_holdings
  ADD INDEX idx_review_holdings_review (review_id),
  ADD INDEX idx_review_holdings_stock (stock_code);
