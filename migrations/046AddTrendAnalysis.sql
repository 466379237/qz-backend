-- ============================================================
-- 046 股价趋势分析功能
-- 新增字段：股价趋势类型 + 趋势持续天数
-- 涉及表：holding_snapshots / stock_pool / review_holdings
-- 新增配置：sys_configs.trend_flat_threshold 横盘振幅阈值
-- ============================================================

-- 持仓快照表新增趋势字段（每次上传时记录当时的趋势）
ALTER TABLE holding_snapshots
  ADD COLUMN trend_type VARCHAR(16) DEFAULT NULL COMMENT '股价趋势: 连涨/连跌/横盘/无',
  ADD COLUMN trend_days INT DEFAULT NULL COMMENT '趋势持续天数';

-- 股池表新增趋势字段（最新状态，每次上传时同步更新）
ALTER TABLE stock_pool
  ADD COLUMN trend_type VARCHAR(16) DEFAULT NULL COMMENT '股价趋势: 连涨/连跌/横盘/无',
  ADD COLUMN trend_days INT DEFAULT NULL COMMENT '趋势持续天数';

-- 复盘持股明细表新增趋势字段（创建复盘时从快照复制，固化上传时的趋势）
ALTER TABLE review_holdings
  ADD COLUMN trend_type VARCHAR(16) DEFAULT NULL COMMENT '股价趋势: 连涨/连跌/横盘/无',
  ADD COLUMN trend_days INT DEFAULT NULL COMMENT '趋势持续天数';

-- 常用配置：横盘振幅阈值（%），可在「设置 > 常用配置」页面修改
-- 复用 sys_configs 表，config_group='system'，与 sync_interval 等并列
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES (UUID(), 'trend_flat_threshold', '4', '横盘振幅阈值(%)', 'system', '股价趋势分析时，近K天最高价与最低价振幅≤此值视为横盘，默认4', 1, NOW(), NOW());
