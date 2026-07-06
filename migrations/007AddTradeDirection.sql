-- ============================================================
-- 迁移脚本 007: 添加交易方向数据字典
-- 功能：插入买入/卖出两个字典值，用于交易模块的方向选择
-- ============================================================

-- 先清空已存在的 trade_direction 占位数据
DELETE FROM data_dicts WHERE dict_type = 'trade_direction';

-- 插入正确的字典值
INSERT INTO data_dicts (dict_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, created_at, updated_at)
VALUES
  ('trade_direction', '交易方向', 'trade_direction', '买入', 'BUY', 1, TRUE, NOW(), NOW()),
  ('trade_direction', '交易方向', 'trade_direction', '卖出', 'SELL', 2, TRUE, NOW(), NOW());
