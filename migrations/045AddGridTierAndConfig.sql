-- 网格交易档位推荐系统 - 新增字段和配置
-- 2026-07-22

-- 1. stock_pool 表新增 grid_tier 字段（存放系统自动计算的网格交易推荐档位）
ALTER TABLE stock_pool ADD COLUMN grid_tier varchar(32) DEFAULT NULL COMMENT '网格交易推荐档位' AFTER grid_trading;

-- 2. sys_configs 插入 grid_trading_count 配置项（网格交易计算时的交易次数因子）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES (UUID(), 'grid_trading_count', '2', '网格交易次数', 'grid_trading', '网格交易计算时的交易次数因子', 1, NOW(), NOW());
