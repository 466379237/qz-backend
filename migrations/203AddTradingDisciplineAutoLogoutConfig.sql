-- 203：交易前复习 - 11:30 自动退出独立开关
--
-- 与 pre_trade_review_enabled 的关系：
--   遮罩开关（pre_trade_review_enabled）= 是否显示交易前复习遮罩，同时作为自动退出的前置条件；
--   本开关（trading_discipline_auto_logout_enabled）= 只控制 11:30 自动退出。
-- 因此关闭本开关时仍保留遮罩；关闭遮罩开关时两者都不生效。

INSERT INTO sys_configs
  (uuid, config_key, config_name, config_value, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'trading_discipline_auto_logout_enabled', '11:30 自动退出开关', 'true', 'system',
       '独立开关：关闭后仍显示交易前复习遮罩，但不再执行 11:30 自动退出', 1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (
  SELECT 1 FROM sys_configs WHERE config_key = 'trading_discipline_auto_logout_enabled'
);
