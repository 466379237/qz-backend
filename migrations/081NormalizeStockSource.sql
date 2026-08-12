-- ============================================================
-- 081 归一化股票来源历史别名
-- 将 stock_pool.stock_source 中的中文别名改为数据字典 value
-- 背景：「东方财富自选」等与 dict_value（SELF_SELECT）不一致时，
--       个人复盘/股池策略配置下拉无法命中选项，界面显示为空
-- ============================================================

UPDATE stock_pool
SET stock_source = 'SELF_SELECT', updated_at = NOW()
WHERE stock_source IN ('东方财富自选', '自选');

UPDATE stock_pool
SET stock_source = 'NORTH_MASTER', updated_at = NOW()
WHERE stock_source = '北向大师';

UPDATE stock_pool
SET stock_source = 'RIDE_THE_WIND', updated_at = NOW()
WHERE stock_source = '乘风而上';

UPDATE stock_pool
SET stock_source = 'MORNING_STAR', updated_at = NOW()
WHERE stock_source = '早盘之星';

UPDATE stock_pool
SET stock_source = 'CB_POOL', updated_at = NOW()
WHERE stock_source = '可转债池';

UPDATE stock_pool
SET stock_source = 'ETF_POOL', updated_at = NOW()
WHERE stock_source = 'ETF池';
