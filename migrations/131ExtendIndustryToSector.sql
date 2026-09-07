-- 131: stock_pool.industry 语义由「行业（字典）」改为「板块（东财行业+概念，自由名称多选）」
-- 列扩为 varchar(512) 以容纳多板块名拼接串（幂等：重复执行仅重复 MODIFY，无副作用）
ALTER TABLE stock_pool
  MODIFY COLUMN industry VARCHAR(512) NULL
  COMMENT '板块（多选，英文逗号分隔板块名，来源：东财个股所属板块/用户手填）';
