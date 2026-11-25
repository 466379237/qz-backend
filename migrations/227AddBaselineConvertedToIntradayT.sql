-- ============================================================
-- 迁移 227: 做T记录增加「已转基数」审计列
--   口径：
--     1) 做T数 = 未完成（OPEN/PARTIAL）且未转基数的做T剩余数量动态推导；
--     2) 手动「做T转基数」后写 baseline_converted_at，记录从做T统计与
--        持仓详情做T模块列表中移除，但保留主表与分笔审计；
--     3) 仅新增列，不建表、不改状态枚举，重复执行时由 migrate.ts 跳过 1060。
-- 幂等性：列已存在时 migrate.ts 捕获 errno 1060 跳过
-- ============================================================

ALTER TABLE intraday_t_records
  ADD COLUMN baseline_converted_at DATETIME NULL COMMENT '转为基数的时刻，非空表示已转、不再参与做T统计';

ALTER TABLE intraday_t_records
  ADD COLUMN baseline_converted_by BIGINT NULL COMMENT '执行转基数的用户ID';
