-- ============================================================
-- 047 趋势参考字典
-- 功能：
--   1. 插入 CATALOG 类目行：趋势参考（stock_trend_rules）
--   2. 插入 7 条 ITEM 字典值行：
--      - 连涨类（3/5/7 天）：UP_3 / UP_5 / UP_7
--      - 连跌类（2/5/8 天）：DOWN_2 / DOWN_5 / DOWN_8
--      - 横盘类（任意天数）：FLAT
--   3. dict_value 编码规则：{趋势前缀}_{天数}，如 UP_3 / DOWN_8 / FLAT
--      前端根据当前 trendType + trendDays 构造目标 value 进行匹配
-- ============================================================

-- 1. 清理旧数据（幂等处理，避免重复）
DELETE FROM data_dicts WHERE dict_key = 'stock_trend_rules';

-- 2. 插入 CATALOG 类目行
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES (UUID(), 'CATALOG', '趋势参考', 'stock_trend_rules', '', '', 0, TRUE, '个人总结的A股短线买卖点位规律', NOW(), NOW());

-- 3. 插入 ITEM 字典值行
--    dict_value 编码：UP_{天数} / DOWN_{天数} / FLAT
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  -- 连涨类（仅在 trendType='连涨' 时匹配）
  (UUID(), 'ITEM', '趋势参考', 'stock_trend_rules', '连涨3天预警', 'UP_3', 1, TRUE, '连涨 3 天需警惕，关注是否见顶', NOW(), NOW()),
  (UUID(), 'ITEM', '趋势参考', 'stock_trend_rules', '连涨5天高抛', 'UP_5', 2, TRUE, '连涨 5 天后下跌概率大，可考虑高抛', NOW(), NOW()),
  (UUID(), 'ITEM', '趋势参考', 'stock_trend_rules', '连涨7天必跌', 'UP_7', 3, TRUE, '连涨 7 天后大概率下跌，建议减仓', NOW(), NOW()),
  -- 连跌类（仅在 trendType='连跌' 时匹配）
  (UUID(), 'ITEM', '趋势参考', 'stock_trend_rules', '连跌2天观望', 'DOWN_2', 4, TRUE, '连跌 2 天暂观望，等待趋势确认', NOW(), NOW()),
  (UUID(), 'ITEM', '趋势参考', 'stock_trend_rules', '连跌5天关注', 'DOWN_5', 5, TRUE, '连跌 5 天需关注，可能接近底部', NOW(), NOW()),
  (UUID(), 'ITEM', '趋势参考', 'stock_trend_rules', '连跌8天买入', 'DOWN_8', 6, TRUE, '连跌 8 天后大概率触底，可考虑买入', NOW(), NOW()),
  -- 横盘类（仅在 trendType='横盘' 时匹配，任意天数均匹配）
  (UUID(), 'ITEM', '趋势参考', 'stock_trend_rules', '横盘待变盘', 'FLAT', 7, TRUE, '横盘整理后即将选择方向，需密切关注', NOW(), NOW());
