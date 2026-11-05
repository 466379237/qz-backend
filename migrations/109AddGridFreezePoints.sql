-- 网格交易冻结点功能：stock_pool 新增 grid_freeze_points 列（JSON 字符串数组）
ALTER TABLE stock_pool ADD COLUMN grid_freeze_points TEXT NULL COMMENT '网格交易-冻结点列表(JSON)';