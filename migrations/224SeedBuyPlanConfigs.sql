-- ============================================================
-- 迁移 224: 买入计划 / 违纪检测配置（group = review）
--   说明：默认值与 src/constants/buyPlanParams.ts 必须一致，避免「SQL 一套、代码一套」。
--   幂等性：INSERT ... ON DUPLICATE KEY UPDATE，重复执行安全；
--           冲突时只刷新名称/说明，不覆盖用户已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'review_buy_plan_enabled', '1', '买入计划总开关', 'review', '关闭后不建计划、不做基数与增量检测；已有计划只读', 1, NOW(), NOW()),
  (UUID(), 'discipline_auto_check_enabled', '1', '违纪自动检测开关', 'review', '关闭后不登记违纪、不提醒；做T手动登记不受影响', 1, NOW(), NOW()),
  (UUID(), 'buy_plan_valid_trading_days', '1', '买入计划默认有效交易日数', 'review', '计划默认从下一交易日起生效 N 个交易日', 1, NOW(), NOW()),
  (UUID(), 'discipline_qty_tolerance', '0', '数量匹配容差', 'review', '持仓差额超过该容差才提醒；0 表示偏差即提醒（送转股等可手动豁免）', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  description = VALUES(description),
  updated_at = NOW();
