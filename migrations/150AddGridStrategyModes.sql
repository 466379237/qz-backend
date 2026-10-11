-- ============================================================
-- 迁移脚本 150: 网格交易策略模式重构（平衡木 + 跷跷板）
-- 功能：
--   1. 清除 trading_strategy 字典旧值（532/352，无实际作用）
--   2. 新增两种有实际推荐逻辑的策略模式：
--      - 平衡木模式（保守，适合震荡市）：涨 = 跌 × 1.1 同步，市场状态等比缩放
--      - 跷跷板模式（激进，适合趋势市）：趋势侧不对称放大（×2.0/×1.5），
--        震荡时保持涨 = 跌 × 1.1 同步，趋势转换节点提示调整仓位
--   3. 更新 sys_configs.grid_status_factors 为平衡木默认系数（等比缩放）
--   4. 新增 sys_configs.grid_seesaw_factors 跷跷板默认系数（不对称缩放）
-- 幂等性：
--   - data_dicts 先 DELETE 后 INSERT，重复执行安全
--   - sys_configs 用 INSERT ... WHERE NOT EXISTS；grid_status_factors
--     因需更新旧值（旧表只有下跌×1.5不对称系数），改为 DELETE + INSERT
-- ============================================================

-- 1. 清除 trading_strategy 字典旧值（含 CATALOG 类目行）
DELETE FROM data_dicts WHERE dict_key = 'trading_strategy';

-- 2. 写入 CATALOG 类目行 + 两种策略模式 ITEM（CATALOG 行 dict_label/dict_value 置空，与迁移 026 模式一致）
INSERT INTO data_dicts (uuid, dict_row_type, dict_name, dict_key, dict_label, dict_value, sort, enabled, description, created_at, updated_at)
VALUES
  (UUID(), 'CATALOG', '交易策略', 'trading_strategy', '', '', 0, TRUE, '网格交易策略模式：平衡木（震荡市）+ 跷跷板（趋势市）', NOW(), NOW()),
  (UUID(), 'ITEM', '交易策略', 'trading_strategy', '平衡木模式', '平衡木模式', 1, TRUE, '保守，适合震荡市：涨 = 跌 × 1.1 同步，市场状态变化等比缩放两侧档位', NOW(), NOW()),
  (UUID(), 'ITEM', '交易策略', 'trading_strategy', '跷跷板模式', '跷跷板模式', 2, TRUE, '激进，适合趋势市：趋势侧档位放大（×2.0/×1.5），震荡时保持 1:1.1 同步；趋势转换节点弹窗提示调整仓位', NOW(), NOW());

-- 3. 清除 stock_pool.trading_strategy 中已失效的旧值（532/352），置 NULL 由用户重新选择
UPDATE stock_pool SET trading_strategy = NULL WHERE trading_strategy IN ('532', '352');

-- 4. 更新 grid_status_factors 为平衡木默认系数（等比缩放）
--    旧值仅下跌 down×1.5 单方向放大，会产生连续操作后「高价买低价卖」问题
--    新值按市场状态等比缩放，维持涨 = 跌 × 1.1 同步关系
DELETE FROM sys_configs WHERE config_key = 'grid_status_factors';
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
VALUES (UUID(), 'grid_status_factors',
  '{"上升":{"up":1.2,"down":1.2},"下跌":{"up":1.5,"down":1.5},"震荡":{"up":1,"down":1},"超买":{"up":1.25,"down":1.25},"超卖":{"up":0.8,"down":0.8}}',
  '平衡木模式状态系数', 'grid_trading',
  '平衡木模式（震荡市）：按市场状态等比缩放涨跌档位，维持涨 = 跌 × 1.1 同步关系。JSON: {市场状态: {up: 涨档系数, down: 跌档系数}}',
  1, NOW(), NOW());

-- 5. 新增 grid_seesaw_factors 跷跷板默认系数（不对称缩放）
--    趋势侧 ×2.0（倾向大幅操作），另一侧 ×1.5；震荡时强制涨 = 跌 × 1.1 同步
INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, description, enabled, created_at, updated_at)
SELECT UUID(), 'grid_seesaw_factors',
  '{"上升":{"up":2.0,"down":1.5},"下跌":{"up":1.5,"down":2.0},"震荡":{"up":1,"down":1},"超买":{"up":2.0,"down":1.5},"超卖":{"up":1.5,"down":2.0}}',
  '跷跷板模式状态系数', 'grid_trading',
  '跷跷板模式（趋势市）：趋势侧档位放大 ×2.0，另一侧 ×1.5；震荡时强制涨 = 跌 × 1.1 同步；趋势转换节点弹窗提示调整仓位。JSON: {市场状态: {up: 涨档系数, down: 跌档系数}}',
  1, NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM sys_configs WHERE config_key = 'grid_seesaw_factors');
