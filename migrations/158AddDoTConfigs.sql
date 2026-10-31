-- ============================================================
-- 迁移脚本 158: 日内做T 费率/阈值配置（group = do_t）
-- 说明：P0 只落费用与登记硬校验相关的 10 项；AI、调度、提醒相关键留到 P1/P2。
-- 幂等性：INSERT ... ON DUPLICATE KEY UPDATE，重复执行安全；
--         冲突时只刷新名称/说明，不覆盖用户已改的 config_value。
-- ============================================================

INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES
  (UUID(), 'do_t_commission_rate', '0.00025', '做T佣金率', 'do_t', '佣金率（万 2.5），按单边成交额计，低于最低佣金时取最低佣金', 1, NOW(), NOW()),
  (UUID(), 'do_t_min_commission', '5', '做T最低佣金', 'do_t', '单笔最低佣金（元），小额单子会被最低佣金摊薄', 1, NOW(), NOW()),
  (UUID(), 'do_t_stamp_tax_rate', '0.0005', '做T印花税率', 'do_t', '印花税（仅卖出、仅 STOCK；ETF/可转债免）', 1, NOW(), NOW()),
  (UUID(), 'do_t_transfer_fee_rate', '0.00001', '做T过户费率', 'do_t', '过户费（仅 STOCK，买卖双边）', 1, NOW(), NOW()),
  (UUID(), 'do_t_other_fee_rate', '0', '做T其它费率', 'do_t', '其它费用（规费/经手费等），默认 0', 1, NOW(), NOW()),
  (UUID(), 'do_t_slippage_rate', '0.001', '做T滑点假设', 'do_t', '单边滑点安全垫（0.1%），只参与「值得做」判断与展示，不参与不亏价', 1, NOW(), NOW()),
  (UUID(), 'do_t_target_rate_default', '0.005', '做T默认目标收益率', 'do_t', '默认目标收益率（0.5%，占首腿成交额）', 1, NOW(), NOW()),
  (UUID(), 'do_t_max_sell_ratio', '0.3', '反T单次卖出上限', 'do_t', '反T 单次卖出数量占总持仓上限（30%）', 1, NOW(), NOW()),
  (UUID(), 'do_t_max_position_ratio', '0.4', '正T买入后仓位上限', 'do_t', '正T 买入后单股持仓市值占总持仓市值上限（40%）', 1, NOW(), NOW()),
  (UUID(), 'do_t_cash_reserve_ratio', '0.1', '正T现金预留比例', 'do_t', '正T 买入后至少保留的现金比例（10%，防打光子弹）', 1, NOW(), NOW())
ON DUPLICATE KEY UPDATE
  config_name = VALUES(config_name),
  description = VALUES(description),
  updated_at = NOW();
