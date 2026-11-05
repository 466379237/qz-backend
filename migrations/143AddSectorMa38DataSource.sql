-- 板块38评分表新增 K线数据来源列（追溯 mx/eastmoney/no_data）
-- 幂等由 migrate.ts 的 try/catch 兜底：列已存在时 ALTER 抛 Duplicate column，迁移块捕获后 warn 跳过
ALTER TABLE sector_ma38_score ADD COLUMN data_source varchar(16) NOT NULL DEFAULT 'no_data';