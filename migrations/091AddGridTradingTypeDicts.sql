-- ============================================================
-- 迁移脚本 091: ETF 和可转债网格交易档位字典
-- 功能：
--   1. 新增 ETF 网格交易档位字典（grid_trading_etf）
--   2. 新增可转债网格交易档位字典（grid_trading_cb）
--   3. ETF 和转债使用更小的网格区间（1.1/1、1.1/2、2.2/2、2.2/3）
-- ============================================================

-- 1. ETF 网格交易档位字典（CATALOG 行）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
SELECT
  UUID(),
  'CATALOG',
  'ETF网格交易',
  'grid_trading_etf',
  '',
  '',
  0,
  TRUE,
  'ETF网格交易策略（4个档位，网格区间较小）',
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM data_dicts WHERE dict_key = 'grid_trading_etf' AND dict_row_type = 'CATALOG' AND deleted_at IS NULL
);

-- 2. ETF 网格交易档位字典（ITEM 行）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', 'ETF网格交易', 'grid_trading_etf', '1.1/1', '1.1/1', 1, TRUE, '买入1.1%卖出1%', NOW(), NOW()),
  (UUID(), 'ITEM', 'ETF网格交易', 'grid_trading_etf', '1.1/2', '1.1/2', 2, TRUE, '买入1.1%卖出2%', NOW(), NOW()),
  (UUID(), 'ITEM', 'ETF网格交易', 'grid_trading_etf', '2.2/2', '2.2/2', 3, TRUE, '买入2.2%卖出2%', NOW(), NOW()),
  (UUID(), 'ITEM', 'ETF网格交易', 'grid_trading_etf', '2.2/3', '2.2/3', 4, TRUE, '买入2.2%卖出3%', NOW(), NOW());

-- 3. 可转债网格交易档位字典（CATALOG 行）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
SELECT
  UUID(),
  'CATALOG',
  '可转债网格交易',
  'grid_trading_cb',
  '',
  '',
  0,
  TRUE,
  '可转债网格交易策略（4个档位，网格区间较小）',
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM data_dicts WHERE dict_key = 'grid_trading_cb' AND dict_row_type = 'CATALOG' AND deleted_at IS NULL
);

-- 4. 可转债网格交易档位字典（ITEM 行）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '可转债网格交易', 'grid_trading_cb', '1.1/1', '1.1/1', 1, TRUE, '买入1.1%卖出1%', NOW(), NOW()),
  (UUID(), 'ITEM', '可转债网格交易', 'grid_trading_cb', '1.1/2', '1.1/2', 2, TRUE, '买入1.1%卖出2%', NOW(), NOW()),
  (UUID(), 'ITEM', '可转债网格交易', 'grid_trading_cb', '2.2/2', '2.2/2', 3, TRUE, '买入2.2%卖出2%', NOW(), NOW()),
  (UUID(), 'ITEM', '可转债网格交易', 'grid_trading_cb', '2.2/3', '2.2/3', 4, TRUE, '买入2.2%卖出3%', NOW(), NOW());
