-- 网格交易推荐参数：金额配置项
-- 2026-09-01
-- 目标：个人复盘「条件交易-网格交易」推荐参数模块按 金额÷现价 计算交易数量
-- 金额可在常用设置「网格交易」分组调整（config_group = grid_trading）

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT
  UUID(),
  'grid_trading_amount',
  '5000',
  '网格交易金额',
  'grid_trading',
  '网格交易推荐参数计算金额（元）：一键填充时按 金额÷现价 四舍五入计算卖出/买入数量',
  1,
  NOW(),
  NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'grid_trading_amount' AND deleted_at IS NULL
);
