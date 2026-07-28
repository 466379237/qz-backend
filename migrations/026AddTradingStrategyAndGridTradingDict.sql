-- ============================================================
-- 迁移脚本 026: 添加交易策略与网格交易数据字典
-- 功能：
--   1. 添加"交易策略"字典（trading_strategy）
--   2. 添加"网格交易"字典（grid_trading）
-- ============================================================

-- 1. 清理旧的 trading_strategy 数据（幂等处理）
DELETE FROM data_dicts WHERE dict_key = 'trading_strategy';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '交易策略', 'trading_strategy', '', '', 0, TRUE, '交易策略（最大10笔，3次交易，交易比例）', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '交易策略', 'trading_strategy', '532', '532', 1, TRUE, '最大10笔，3次交易，交易比例5:3:2', NOW(), NOW()),
  (UUID(), 'ITEM', '交易策略', 'trading_strategy', '352', '352', 2, TRUE, '最大10笔，3次交易，交易比例3:5:2', NOW(), NOW());

-- 4. 清理旧的 grid_trading 数据（幂等处理）
DELETE FROM data_dicts WHERE dict_key = 'grid_trading';

-- 5. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '网格交易', 'grid_trading', '', '', 0, TRUE, '网格交易策略（3个档位）', NOW(), NOW());

-- 6. 插入 ITEM 字典值行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '网格交易', 'grid_trading', '4/2.5', '4/2.5', 1, TRUE, '3档位-买入4%卖出2.5%', NOW(), NOW()),
  (UUID(), 'ITEM', '网格交易', 'grid_trading', '5/3', '5/3', 2, TRUE, '3档位-买入5%卖出3%', NOW(), NOW()),
  (UUID(), 'ITEM', '网格交易', 'grid_trading', '3.5/2', '3.5/2', 3, TRUE, '3档位-买入3.5%卖出2%', NOW(), NOW());
