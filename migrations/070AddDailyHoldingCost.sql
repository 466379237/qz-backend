-- 日资金持有成本 + 本轮累计
-- 2026-08-06

-- 1. 持仓快照：当天持有成本、本轮累计持有成本
ALTER TABLE holding_snapshots
  ADD COLUMN daily_holding_cost DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT '当天资金持有成本' AFTER total_cost,
  ADD COLUMN round_holding_cost DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT '本轮累计资金持有成本(截至本快照)' AFTER daily_holding_cost;

-- 2. 股池：本轮累计持有成本
ALTER TABLE stock_pool
  ADD COLUMN round_holding_cost DECIMAL(14,2) NOT NULL DEFAULT 0 COMMENT '本轮累计资金持有成本' AFTER version;

-- 3. 常用配置：日资金持有成本率（万分之，默认 5）
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES (
  UUID(),
  'daily_holding_cost_rate',
  '5',
  '日资金持有成本率(万分之)',
  'holding',
  '每天资金持有成本=券商成本总额×该值/10000，并入本轮股票成本；默认万分之5',
  1,
  NOW(),
  NOW()
);
