-- ============================================================
-- 迁移脚本 088: 条件交易字段 + 止盈止损数据字典
-- 功能：
--   1. 添加"止盈止损"字典（stop_profit_loss：开启/关闭）
--   2. stock_pool 表新增条件交易字段
-- ============================================================

-- 1. 清理旧的 stop_profit_loss 数据（幂等处理）
DELETE FROM data_dicts WHERE dict_key = 'stop_profit_loss';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '止盈止损', 'stop_profit_loss', '', '', 0, TRUE, '止盈止损（开启/关闭）', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'ITEM', '止盈止损', 'stop_profit_loss', '开启', 'ON', 1, TRUE, '开启止盈止损', NOW(), NOW()),
  (UUID(), 'ITEM', '止盈止损', 'stop_profit_loss', '关闭', 'OFF', 2, TRUE, '关闭止盈止损', NOW(), NOW());

-- 4. stock_pool 表新增条件交易字段
ALTER TABLE stock_pool
  ADD COLUMN stop_profit_loss VARCHAR(16) DEFAULT NULL COMMENT '止盈止损（数据字典：stop_profit_loss，ON=开启/OFF=关闭）' AFTER amount_lock,
  ADD COLUMN pullback_sell_peak DECIMAL(10,3) DEFAULT NULL COMMENT '回落卖出-顶点价' AFTER stop_profit_loss,
  ADD COLUMN pullback_sell_cumulative DECIMAL(10,2) DEFAULT NULL COMMENT '回落卖出-累计回落百分比' AFTER pullback_sell_peak,
  ADD COLUMN bounce_buy_low DECIMAL(10,3) DEFAULT NULL COMMENT '反弹买入-低点价' AFTER pullback_sell_cumulative,
  ADD COLUMN bounce_buy_cumulative DECIMAL(10,2) DEFAULT NULL COMMENT '反弹买入-累计反弹百分比' AFTER bounce_buy_low;
