-- 板块38评分新增数据状态列：区分正常评分('ok')与三源均无法取到K线的占位('no_data')
-- 保证读库优先可覆盖全板块，避免因少数板块永不落库而每次进入都全量重算
ALTER TABLE sector_ma38_score ADD COLUMN data_status VARCHAR(8) NOT NULL DEFAULT 'ok' COMMENT '数据状态: ok=评分计算成功, no_data=取不到K线占位(总分0)' AFTER high_low;